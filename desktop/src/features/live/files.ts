import type { LiveApi } from "./api";
import type { LiveEntry } from "./model";

const PIECE = 2 * 1024 * 1024;
const LIMIT = 128 * 1024 * 1024;
const PARALLEL = 4;
export const STALL_MS = 30_000;

export type Mp4Index = "unknown" | "front" | "end" | "none";
export type Mp4Scan = { index: Mp4Index; moovEnd: number };
export type FileState = {
  url: string;
  blob: Blob | null;
  loaded: number;
  playable: number;
  total: number;
  percent: number;
  loading: boolean;
  complete: boolean;
  index: Mp4Index;
  error: string;
};

type HeldFile = {
  size: number;
  mime: string;
  result: Promise<string>;
  url?: string;
  blob?: Blob;
  earlyUrl?: string;
  earlyBytes: number;
  tempUrls: string[];
  chunks: (Uint8Array | undefined)[];
  contiguous: number;
  state: FileState;
  playableWaiters: Array<{ resolve: (url: string) => void; reject: (error: Error) => void }>;
  stop?: () => void;
};

const keyOf = (project: string, item: string, entry: LiveEntry) => `${project}/${item}/${entry.id}/${entry.sha256}`;

/** Scans top-level ISO BMFF boxes in contiguous prefix chunks to find whether `moov` precedes `mdat`. */
export function inspectMp4(chunks: (Uint8Array | undefined)[], contiguousCount: number, totalSize: number): Mp4Scan {
  const available = contiguousCount === 0 ? 0 : (contiguousCount - 1) * PIECE + (chunks[contiguousCount - 1]?.length ?? 0);
  const byteAt = (pos: number) => chunks[Math.floor(pos / PIECE)]![pos % PIECE];
  const u32 = (pos: number) => ((byteAt(pos) << 24) | (byteAt(pos + 1) << 16) | (byteAt(pos + 2) << 8) | byteAt(pos + 3)) >>> 0;
  const fourCC = (pos: number) => String.fromCharCode(byteAt(pos), byteAt(pos + 1), byteAt(pos + 2), byteAt(pos + 3));
  let pos = 0, sawFtyp = false;
  while (pos + 8 <= available) {
    const size32 = u32(pos), type = fourCC(pos + 4);
    if (!/^[\x20-\x7e]{4}$/.test(type)) return { index: sawFtyp ? "end" : "none", moovEnd: 0 };
    let boxSize: number;
    if (size32 === 1) {
      if (pos + 16 > available) return { index: "unknown", moovEnd: 0 };
      boxSize = u32(pos + 8) * 0x100000000 + u32(pos + 12);
      if (boxSize < 16) return { index: sawFtyp ? "end" : "none", moovEnd: 0 };
    } else if (size32 === 0) {
      boxSize = totalSize - pos;
      if (boxSize < 8) return { index: sawFtyp ? "end" : "none", moovEnd: 0 };
    } else if (size32 < 8) {
      return { index: sawFtyp ? "end" : "none", moovEnd: 0 };
    } else {
      boxSize = size32;
    }
    if (type === "ftyp") sawFtyp = true;
    else if (pos === 0 && !["wide", "free", "skip"].includes(type)) return { index: "none", moovEnd: 0 };
    if (type === "moov") return sawFtyp ? { index: "front", moovEnd: pos + boxSize } : { index: "none", moovEnd: 0 };
    if (type === "mdat") return { index: sawFtyp ? "end" : "none", moovEnd: 0 };
    pos += boxSize;
    if (pos >= totalSize) break;
  }
  return available >= totalSize ? { index: sawFtyp ? "end" : "none", moovEnd: 0 } : { index: "unknown", moovEnd: 0 };
}

function contiguousBytesOf(chunks: (Uint8Array | undefined)[], count: number) {
  return count === 0 ? 0 : (count - 1) * PIECE + (chunks[count - 1]?.length ?? 0);
}

function toError(cause: Error | string) {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export class LiveFiles {
  private held = new Map<string, HeldFile>();
  private used = new Map<string, number>();
  private listeners = new Map<string, Set<(state: FileState) => void>>();
  private bytes = 0;
  private disposed = false;

  /** `ready` is asked before each piece; it can hold a long file back. */
  constructor(private read: LiveApi["file"], private limit = LIMIT, private ready?: () => Promise<void>, private stallMs = STALL_MS) {}

  /** While something shows a file it stays; the call that comes back ends that. */
  use(project: string, item: string, entry: LiveEntry) {
    const key = keyOf(project, item, entry);
    this.used.set(key, (this.used.get(key) ?? 0) + 1);
    return () => { const left = (this.used.get(key) ?? 1) - 1; if (left > 0) this.used.set(key, left); else this.used.delete(key); };
  }

  peek(project: string, item: string, entry: LiveEntry): FileState | null {
    return this.held.get(keyOf(project, item, entry))?.state ?? null;
  }

  subscribe(project: string, item: string, entry: LiveEntry, listener: (state: FileState) => void) {
    const key = keyOf(project, item, entry);
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(listener);
    const held = this.held.get(key);
    if (held) listener(held.state);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(key);
    };
  }

  private emit(key: string, state: FileState) {
    const set = this.listeners.get(key);
    if (set) for (const fn of set) fn(state);
  }

  private revokeHolder(file: HeldFile) {
    if (file.url && !file.tempUrls.includes(file.url)) URL.revokeObjectURL(file.url);
    for (const url of file.tempUrls) URL.revokeObjectURL(url);
    file.tempUrls.length = 0;
  }

  /** Lets go of the oldest files nobody shows until `size` more fits. */
  private makeRoom(size: number) {
    for (const [key, file] of this.held) {
      if (this.bytes + size <= this.limit) return;
      if (!file.url || this.used.has(key)) continue;
      this.revokeHolder(file); this.held.delete(key); this.bytes = Math.max(0, this.bytes - file.size);
    }
  }

  get(project: string, item: string, entry: LiveEntry): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("Live is closed."));
    const key = keyOf(project, item, entry);
    const hit = this.held.get(key);
    if (hit) return hit.result;
    this.makeRoom(entry.size);
    if (entry.size <= 0 || entry.size > 64 * 1024 * 1024 || this.bytes + entry.size > this.limit) {
      const error = new Error("This view has reached its memory limit. Close Live and open it again.");
      this.emit(key, { url: "", blob: null, loaded: 0, playable: 0, total: entry.size, percent: 0, loading: false, complete: false, index: "unknown", error: error.message });
      return Promise.reject(error);
    }
    this.bytes += entry.size;
    const initial: FileState = { url: "", blob: null, loaded: 0, playable: 0, total: entry.size, percent: 0, loading: true, complete: false, index: "unknown", error: "" };
    const holder: HeldFile = {
      size: entry.size, mime: entry.mime, result: Promise.resolve(""), earlyBytes: 0, tempUrls: [], chunks: [], contiguous: 0, state: initial, playableWaiters: [],
    };
    this.held.set(key, holder);
    this.emit(key, initial);
    holder.result = this.download(key, project, item, entry, holder).then(blob => {
      if (this.disposed) throw new Error("Live is closed.");
      holder.blob = blob;
      if (blob.size < entry.size && holder.earlyUrl) {
        holder.url = holder.earlyUrl;
        return holder.url;
      }
      holder.url = URL.createObjectURL(blob);
      holder.state = {
        url: holder.url, blob, loaded: entry.size, playable: entry.size, total: entry.size, percent: 100, loading: false, complete: true, index: holder.state.index, error: "",
      };
      this.emit(key, holder.state);
      for (const waiter of holder.playableWaiters.splice(0)) waiter.resolve(holder.url);
      return holder.url;
    }).catch(cause => {
      const error = toError(cause instanceof Error ? cause : String(cause));
      this.revokeHolder(holder);
      this.held.delete(key);
      this.bytes = Math.max(0, this.bytes - entry.size);
      holder.state = { ...holder.state, url: "", blob: null, playable: 0, loading: false, complete: false, error: error.message };
      this.emit(key, holder.state);
      for (const waiter of holder.playableWaiters.splice(0)) waiter.reject(error);
      throw error;
    });
    return holder.result;
  }

  /** Resolves with an early faststart blob URL as soon as `moov` and initial media arrive, or the full URL when complete. */
  getPlayable(project: string, item: string, entry: LiveEntry, { stopAtPlayable = false } = {}): Promise<string> {
    const key = keyOf(project, item, entry);
    const full = this.get(project, item, entry);
    const holder = this.held.get(key);
    if (!holder) return full;
    if (holder.url) return Promise.resolve(holder.url);
    if (holder.earlyUrl) {
      if (stopAtPlayable) holder.stop?.();
      return Promise.resolve(holder.earlyUrl);
    }
    // The waiters carry the failure to this caller; this chain must not surface it again as unhandled.
    full.catch(() => {});
    return new Promise<string>((resolve, reject) => {
      holder.playableWaiters.push({
        resolve: url => { if (stopAtPlayable && !holder.url) holder.stop?.(); resolve(url); },
        reject,
      });
    });
  }

  /** Mints a larger prefix blob URL for a still-loading faststart film when more contiguous pieces have arrived. */
  refreshPlayable(project: string, item: string, entry: LiveEntry): string | null {
    const key = keyOf(project, item, entry);
    const holder = this.held.get(key);
    if (!holder || holder.url || !holder.earlyUrl) return null;
    const available = contiguousBytesOf(holder.chunks, holder.contiguous);
    if (available <= holder.earlyBytes) return null;
    const prefix: Uint8Array[] = [];
    for (let i = 0; i < holder.contiguous; i++) prefix.push(holder.chunks[i]!);
    const nextUrl = URL.createObjectURL(new Blob(prefix, { type: holder.mime }));
    holder.earlyUrl = nextUrl;
    holder.earlyBytes = available;
    holder.tempUrls.push(nextUrl);
    holder.state = { ...holder.state, url: nextUrl, playable: available };
    this.emit(key, holder.state);
    return nextUrl;
  }

  async getBlob(project: string, item: string, entry: LiveEntry): Promise<Blob> {
    await this.get(project, item, entry);
    const blob = this.held.get(keyOf(project, item, entry))?.blob;
    if (!blob || this.disposed) throw new Error("Live is closed.");
    return blob;
  }

  private async download(key: string, project: string, item: string, entry: LiveEntry, holder: HeldFile) {
    const totalPieces = Math.ceil(entry.size / PIECE);
    const chunks = Array.from<Uint8Array | undefined>({ length: totalPieces });
    holder.chunks = chunks;
    let loaded = 0, index: Mp4Index = entry.type === "film" ? "unknown" : "none", moovEnd = 0;
    let aborted = false, stoppedEarly = false, inFlight = 0;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let rejectAbort!: (error: Error) => void;
    const abortPromise = new Promise<never>((_, reject) => { rejectAbort = reject; });
    abortPromise.catch(() => {});

    const clearStall = () => {
      if (stallTimer !== null) { clearTimeout(stallTimer); stallTimer = null; }
    };
    const abortWith = (error: Error) => {
      if (aborted) return;
      aborted = true;
      clearStall();
      rejectAbort(error);
    };
    const armStall = () => {
      clearStall();
      if (aborted || this.disposed || inFlight <= 0) return;
      stallTimer = setTimeout(() => {
        abortWith(new Error(`No data arrived for ${Math.round(this.stallMs / 1000)} seconds. Check your connection and try again.`));
      }, this.stallMs);
    };
    holder.stop = () => { stoppedEarly = true; clearStall(); };

    const readPiece = async (pieceIndex: number) => {
      if (this.ready) await this.ready();
      if (this.disposed) throw new Error("Live is closed.");
      if (aborted || stoppedEarly) return;
      const offset = pieceIndex * PIECE;
      const length = Math.min(PIECE, entry.size - offset);
      inFlight++;
      if (stallTimer === null) armStall();
      let piece;
      try {
        const reading = this.read(project, item, entry.id, offset, length);
        // A lost race (the abort settled first) must not surface this rejection later.
        reading.catch(() => {});
        piece = await Promise.race([reading, abortPromise]);
      } catch (cause) {
        inFlight--;
        if (inFlight <= 0) clearStall();
        const error = toError(cause instanceof Error ? cause : String(cause));
        abortWith(error);
        throw error;
      }
      inFlight--;
      if (inFlight > 0) armStall(); else clearStall();
      if (this.disposed) throw new Error("Live is closed.");
      if (aborted || stoppedEarly) return;
      if (piece.offset !== offset || piece.size !== entry.size || piece.sha256 !== entry.sha256) throw new Error("This file changed while it was loading. Open it again.");
      if (piece.data.length > Math.ceil(length / 3) * 4) throw new Error("This file piece exceeds its size limit.");
      const binary = atob(piece.data);
      if (binary.length !== length) throw new Error("This file is incomplete.");
      chunks[pieceIndex] = Uint8Array.from(binary, c => c.charCodeAt(0));
      loaded += length;
      while (holder.contiguous < totalPieces && chunks[holder.contiguous]) holder.contiguous++;

      if (entry.type === "film") {
        if (index === "unknown") {
          const scan = inspectMp4(chunks, holder.contiguous, entry.size);
          index = scan.index;
          moovEnd = scan.moovEnd;
        }
        const available = contiguousBytesOf(chunks, holder.contiguous);
        if (index === "front" && !holder.earlyUrl && holder.contiguous < totalPieces && available > moovEnd) {
          const prefix: Uint8Array[] = [];
          for (let i = 0; i < holder.contiguous; i++) prefix.push(chunks[i]!);
          holder.earlyUrl = URL.createObjectURL(new Blob(prefix, { type: entry.mime }));
          holder.earlyBytes = available;
          holder.tempUrls.push(holder.earlyUrl);
          for (const waiter of holder.playableWaiters.splice(0)) waiter.resolve(holder.earlyUrl);
        }
      }

      const percent = Math.min(99, Math.floor((loaded / entry.size) * 100));
      holder.state = {
        url: holder.earlyUrl ?? "", blob: null, loaded, playable: holder.earlyBytes, total: entry.size, percent, loading: true, complete: false, index, error: "",
      };
      this.emit(key, holder.state);
    };

    try {
      // Piece 0 carries the container header (and faststart index) and gates visibility before fanning out.
      await readPiece(0);
      if (totalPieces > 1 && !aborted && !stoppedEarly && !this.disposed) {
        let next = 1;
        const worker = async () => {
          while (!aborted && !stoppedEarly && !this.disposed) {
            const idx = next++;
            if (idx >= totalPieces) return;
            await readPiece(idx);
          }
        };
        await Promise.all(Array.from({ length: Math.min(PARALLEL, totalPieces - 1) }, worker));
      }
      if (stoppedEarly) {
        const prefix: Uint8Array[] = [];
        for (let i = 0; i < holder.contiguous; i++) prefix.push(chunks[i]!);
        return new Blob(prefix, { type: entry.mime });
      }
      if (this.disposed) throw new Error("Live is closed.");
      const complete: Uint8Array[] = [];
      for (let i = 0; i < totalPieces; i++) complete.push(chunks[i]!);
      return new Blob(complete, { type: entry.mime });
    } finally {
      clearStall();
    }
  }

  dispose() {
    this.disposed = true;
    for (const value of this.held.values()) {
      value.stop?.();
      this.revokeHolder(value);
    }
    this.held.clear();
    this.listeners.clear();
    this.bytes = 0;
  }
}
