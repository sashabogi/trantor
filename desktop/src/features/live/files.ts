import type { LiveApi } from "./api";
import type { LiveEntry } from "./model";
const PIECE = 2 * 1024 * 1024;
const LIMIT = 128 * 1024 * 1024;
type HeldFile = { size: number; result: Promise<string>; url?: string; blob?: Blob };
export class LiveFiles {
  private held = new Map<string, { size: number; result: Promise<string>; url?: string; blob?: Blob }>();
  private bytes = 0;
  private disposed = false;
  constructor(private read: LiveApi["file"], private limit = LIMIT) {}
  get(project: string, item: string, entry: LiveEntry): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("Live is closed."));
    const key = `${project}/${item}/${entry.id}/${entry.sha256}`;
    const hit = this.held.get(key);
    if (hit) return hit.result;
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
    const blob = this.held.get(`${project}/${item}/${entry.id}/${entry.sha256}`)?.blob;
    if (!blob || this.disposed) throw new Error("Live is closed.");
    return blob;
  }
  private async download(project: string, item: string, entry: LiveEntry) {
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < entry.size;) {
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
