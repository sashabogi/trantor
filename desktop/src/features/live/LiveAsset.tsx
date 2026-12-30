import { createContext, lazy, Suspense, useContext, useEffect, useState, type CSSProperties } from "react";
import type { LiveFiles } from "./files";
import { posterOf, type LiveEntry, type LiveItem } from "./model";
import { useDocumentVisible } from "./sight";
const ModelView = lazy(() => import("./ModelView"));
export const LiveFilesContext = createContext<LiveFiles | null>(null);
export function useAsset(item: LiveItem, entry?: LiveEntry) {
  const files = useContext(LiveFilesContext);
  const [held, setHeld] = useState<{ key: string; url: string; error: string; blob: Blob | null }>({ key: "", url: "", error: "", blob: null });
  const key = entry ? `${item.project}/${item.id}/${entry.id}/${entry.sha256}` : "";
  useEffect(() => {
    let alive = true;
    const free = entry && files ? files.use(item.project, item.id, entry) : () => {};
    if (entry && files) void Promise.all([files.get(item.project, item.id, entry), files.getBlob(item.project, item.id, entry)]).then(([url, blob]) => { if (alive) setHeld({ key, url, blob, error: "" }); }).catch(error => { if (alive) setHeld({ key, url: "", blob: null, error: String(error.message || error) }); });
    return () => { alive = false; free(); };
  }, [files, key, item.project, item.id, entry]);
  return held.key === key ? held : { url: "", blob: null, error: "" };
}
// a small preview isn't worth a big download
export const PREVIEW_FILM = 24 * 1024 * 1024;
// A short media fragment makes WebKit decode a frame before the user presses play.
export function LivePicture({ item, entry }: { item: LiveItem; entry?: LiveEntry }) {
  const picture = posterOf(item, entry);
  const preview = picture ?? (entry?.type === "film" && entry.size <= PREVIEW_FILM ? entry : undefined);
  const asset = useAsset(item, preview), visible = useDocumentVisible();
  // Out of sight a preview gives its decoder back. The film someone opened is LiveFilm, and that one stays.
  if (preview?.type === "film" && !visible) return <div className="live-placeholder">Film</div>;
  if (asset.url && preview?.type === "film") return <video src={`${asset.url}#t=0.1`} aria-label={entry?.title || item.title} muted preload="metadata" playsInline />;
  return asset.url ? <img src={asset.url} alt={entry?.title || item.title} /> : <div className="live-placeholder">{asset.error || (preview ? "Loading picture…" : entry?.type === "sound" ? "Sound" : entry?.type === "film" ? "Film" : "Picture not available yet")}</div>;
}
/** The player takes the film's own shape. A poster of another shape would put an upright film in a wide frame, so then the film's first frame stands in. */
function LiveFilm({ url, poster, controls }: { url: string; poster: string; controls: boolean }) {
  const [film, setFilm] = useState(0);
  const [picture, setPicture] = useState({ url: "", ratio: 0 });
  useEffect(() => {
    if (!poster) return;
    const image = new Image();
    image.onload = () => setPicture({ url: poster, ratio: image.naturalWidth / image.naturalHeight });
    image.src = poster;
    return () => { image.onload = null; };
  }, [poster]);
  const ratio = picture.url === poster ? picture.ratio : 0;
  const shown = poster && !(film && ratio && Math.abs(ratio / film - 1) > .05) ? poster : "";
  // SAFETY: a custom property is valid CSS that React's style type does not name.
  const style = film ? { "--film-shape": film } as CSSProperties : undefined;
  return <video src={shown ? url : `${url}#t=0.1`} poster={shown || undefined} style={style} controls={controls} preload="metadata" playsInline
    onLoadedMetadata={event => { const { videoWidth, videoHeight } = event.currentTarget; if (videoWidth && videoHeight) setFilm(videoWidth / videoHeight); }} />;
}
export function LiveAsset({ item, entry, controls = true }: { item: LiveItem; entry: LiveEntry; controls?: boolean }) {
  const usdz = entry.type === "model" && /\.usdz$/i.test(entry.name);
  const asset = useAsset(item, usdz ? undefined : entry);
  const poster = useAsset(item, entry.type === "image" ? undefined : posterOf(item, entry));
  // A lost file without a picture of its own has nothing to show in its place.
  if (asset.error && (entry.type === "image" || !posterOf(item, entry))) return <p role="alert" className="live-empty">This file could not open. Look at another version, or ask for this one again.</p>;
  if (usdz || asset.error) return <div className="live-fallback"><LivePicture item={item} entry={entry} /><p>{usdz ? "This model is available as a picture here." : "This file could not open. Here is its picture."}</p></div>;
  if (!asset.url) return <LivePicture item={item} entry={entry} />;
  if (entry.type === "model" && asset.blob) return <Suspense fallback={<LivePicture item={item} entry={entry} />}><ModelView blob={asset.blob} title={entry.title} fallback={<LivePicture item={item} entry={entry} />} /></Suspense>;
  if (entry.type === "film") return <LiveFilm key={asset.url} url={asset.url} poster={poster.url} controls={controls} />;
  if (entry.type === "sound") return <audio src={asset.url} controls={controls} preload="metadata" />;
  return <img src={asset.url} alt={entry.title} />;
}
