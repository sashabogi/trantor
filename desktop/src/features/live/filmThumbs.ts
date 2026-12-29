import type { LiveApi } from './api';
import { LiveFiles } from './files';
import type { LiveEntry } from './model';

const MOST = 200, EDGE = 96;
const thumbs = new Map<string, string>();
export const thumbOf = (key: string) => thumbs.get(key);
export function keepThumb(key: string, url: string) {
  thumbs.set(key, url);
  while (thumbs.size > MOST) thumbs.delete(thumbs.keys().next().value!);
}
/** A small still of the frame on show, so the film isn't fetched again each time the list opens. Null when no frame was drawn. */
export function stillOf(film: HTMLVideoElement): string | null {
  const { videoWidth, videoHeight } = film;
  if (!videoWidth || !videoHeight) return null;
  const canvas = document.createElement('canvas'), scale = EDGE / Math.max(videoWidth, videoHeight);
  canvas.width = Math.max(1, Math.round(videoWidth * scale)); canvas.height = Math.max(1, Math.round(videoHeight * scale));
  const pen = canvas.getContext('2d');
  if (!pen) return null;
  try {
    pen.drawImage(film, 0, 0, canvas.width, canvas.height);
    const middle = pen.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    return middle[3] ? canvas.toDataURL('image/jpeg', .8) : null;
  } catch { return null; }
}

let last: Promise<unknown> = Promise.resolve();
/** Films are large, so they load one after the other, and only while somebody still wants them. */
export function filmUrl(api: LiveApi, project: string, item: string, entry: LiveEntry, wanted: () => boolean) {
  const files = new LiveFiles(api.file);
  const url = last.then(() => wanted() ? files.get(project, item, entry) : '');
  last = url.catch(() => {});
  return { url, dispose: () => files.dispose() };
}
