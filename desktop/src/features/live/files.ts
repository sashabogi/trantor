import type { LiveApi } from "./api";
import type { LiveEntry } from "./model";
const PIECE = 2 * 1024 * 1024;
const LIMIT = 128 * 1024 * 1024;
type HeldFile = { size: number; result: Promise<string>; url?: string; blob?: Blob };
const keyOf = (project: string, item: string, entry: LiveEntry) => `${project}/${item}/${entry.id}/${entry.sha256}`;
export class LiveFiles {
  private held = new Map<string, HeldFile>();
  private used = new Map<string, number>();
  private bytes = 0;
  private disposed = false;
  /** `ready` is asked before each piece; it can hold a long file back. */
  constructor(private read: LiveApi["file"], private limit = LIMIT, private ready?: () => Promise<void>) {}
  /** While something shows a file it stays; the call that comes back ends that. */
  use(project: string, item: string, entry: LiveEntry) {
    const key = keyOf(project, item, entry);
    this.used.set(key, (this.used.get(key) ?? 0) + 1);
    return () => { const left = (this.used.get(key) ?? 1) - 1; if (left > 0) this.used.set(key, left); else this.used.delete(key); };
  }
  /** Lets go of the oldest files nobody shows until `size` more fits. */
  private makeRoom(size: number) {
    for (const [key, file] of this.held) {
      if (this.bytes + size <= this.limit) return;
      if (!file.url || this.used.has(key)) continue;
      URL.revokeObjectURL(file.url); this.held.delete(key); this.bytes = Math.max(0, this.bytes - file.size);
    }
  }
  get(project: string, item: string, entry: LiveEntry): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("Live is closed."));
    const key = keyOf(project, item, entry);
    const hit = this.held.get(key);
    if (hit) return hit.result;
    this.makeRoom(entry.size);
    if (entry.size <= 0 || entry.size > 64 * 1024 * 1024 || this.bytes + entry.size > this.limit) return Promise.reject(new Error("This view has reached its memory limit. Close Live and open it again."));
    this.bytes += entry.size;
    const holder: HeldFile = { size: entry.size, result: Promise.resolve("") };
    holder.result = this.download(project, item, entry).then(blob => {
      if (this.disposed) throw new Error("Live is closed.");
      holder.blob = blob; holder.url = URL.createObjectURL(blob); return holder.url;
    }).catch(error => { this.held.delete(key); this.bytes = Math.max(0, this.bytes - entry.size); throw error; });
    this.held.set(key, holder);
    return holder.result;
  }
  async getBlob(project: string, item: string, entry: LiveEntry): Promise<Blob> {
    await this.get(project, item, entry);
    const blob = this.held.get(keyOf(project, item, entry))?.blob;
    if (!blob || this.disposed) throw new Error("Live is closed.");
    return blob;
  }
  private async download(project: string, item: string, entry: LiveEntry) {
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < entry.size;) {
      if (this.ready) await this.ready();
      if (this.disposed) throw new Error("Live is closed.");
      const length = Math.min(PIECE, entry.size - offset);
      const piece = await this.read(project, item, entry.id, offset, length);
      if (this.disposed) throw new Error("Live is closed.");
      if (piece.offset !== offset || piece.size !== entry.size || piece.sha256 !== entry.sha256) throw new Error("This file changed while it was loading. Open it again.");
      if (piece.data.length > Math.ceil(length / 3) * 4) throw new Error("This file piece exceeds its size limit.");
      const binary = atob(piece.data);
      if (binary.length !== length) throw new Error("This file is incomplete.");
      chunks.push(Uint8Array.from(binary, c => c.charCodeAt(0))); offset += length;
    }
    return new Blob(chunks, { type: entry.mime });
  }
  dispose() {
    this.disposed = true;
    for (const value of this.held.values()) if (value.url) URL.revokeObjectURL(value.url);
    this.held.clear(); this.bytes = 0;
  }
}
