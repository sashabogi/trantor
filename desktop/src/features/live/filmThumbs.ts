import type { LiveApi } from './api';
import { LiveFiles } from './files';
import type { LiveEntry } from './model';
import { whenInSight } from './sight';

const MOST = 600, EDGE = 96;
const thumbs = new Map<string, string>();
export const thumbOf = (key: string) => thumbs.get(key);
export function keepThumb(key: string, url: string) {
  thumbs.set(key, url);
  while (thumbs.size > MOST) {
    const [oldest, old] = thumbs.entries().next().value!;
    thumbs.delete(oldest);
    if (old.startsWith('blob:')) URL.revokeObjectURL(old);
  }
}
/** A small copy of a picture, made beside the main thread so a list keeps scrolling. Null where the browser can't do that. */
export async function smallStill(picture: Blob, height: number): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(picture, { resizeHeight: height, resizeQuality: 'medium' }), canvas = document.createElement('canvas');
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext('bitmaprenderer')!.transferFromImageBitmap(bitmap);
    const small = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', .85));
    return small && URL.createObjectURL(small);
  } catch { return null; }
}
/** A small still of the frame on show, so the film isn't fetched again each time the list opens. Null when no frame was drawn. */
export function stillOf(source: HTMLVideoElement, edge = EDGE): string | null {
  const { videoWidth: width, videoHeight: height } = source;
  if (!width || !height) return null;
  const canvas = document.createElement('canvas'), scale = Math.min(1, edge / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale));
  const pen = canvas.getContext('2d');
  if (!pen) return null;
  try {
    pen.drawImage(source, 0, 0, canvas.width, canvas.height);
    const middle = pen.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    return middle[3] ? canvas.toDataURL('image/jpeg', .8) : null;
  } catch { return null; }
}

let last: Promise<unknown> = Promise.resolve();
/** Films are large, so they load one after the other, and only while somebody still wants them. */
export function filmUrl(api: LiveApi, project: string, item: string, entry: LiveEntry, wanted: () => boolean) {
  const files = new LiveFiles(api.file, undefined, whenInSight);
  const url = last.then(() => wanted() ? files.getPlayable(project, item, entry, { stopAtPlayable: true }) : '');
  last = url.catch(() => {});
  return { url, dispose: () => files.dispose() };
}
