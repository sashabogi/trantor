import { createContext, lazy, Suspense, useContext, useEffect, useState } from "react";
import type { LiveFiles } from "./files";
import { posterOf, type LiveEntry, type LiveItem } from "./model";
const ModelView = lazy(() => import("./ModelView"));
export const LiveFilesContext = createContext<LiveFiles | null>(null);
export function useAsset(item: LiveItem, entry?: LiveEntry) {
  const files = useContext(LiveFilesContext);
  const [held, setHeld] = useState<{ key: string; url: string; error: string; blob: Blob | null }>({ key: "", url: "", error: "", blob: null });
  const key = entry ? `${item.project}/${item.id}/${entry.id}/${entry.sha256}` : "";
  useEffect(() => {
    let alive = true;
    if (entry && files) void Promise.all([files.get(item.project, item.id, entry), files.getBlob(item.project, item.id, entry)]).then(([url, blob]) => { if (alive) setHeld({ key, url, blob, error: "" }); }).catch(error => { if (alive) setHeld({ key, url: "", blob: null, error: String(error.message || error) }); });
    return () => { alive = false; };
  }, [files, key, item.project, item.id, entry]);
  return held.key === key ? held : { url: "", blob: null, error: "" };
}
export function LivePicture({ item, entry }: { item: LiveItem; entry?: LiveEntry }) {
  const picture = posterOf(item, entry);
  const asset = useAsset(item, picture);
  return asset.url ? <img src={asset.url} alt={entry?.title || item.title} /> : <div className="live-placeholder">{asset.error || (picture ? "Loading picture…" : entry?.type === "sound" ? "Sound" : "Picture not available yet")}</div>;
}
export function LiveAsset({ item, entry, controls = true }: { item: LiveItem; entry: LiveEntry; controls?: boolean }) {
  const usdz = entry.type === "model" && /\.usdz$/i.test(entry.name);
  const asset = useAsset(item, usdz ? undefined : entry);
  const poster = useAsset(item, entry.type === "image" ? undefined : posterOf(item, entry));
  if (usdz || asset.error) return <div className="live-fallback"><LivePicture item={item} entry={entry} /><p>{usdz ? "This model is available as a picture here." : "This file could not open. Here is its picture."}</p></div>;
  if (!asset.url) return <LivePicture item={item} entry={entry} />;
  if (entry.type === "model" && asset.blob) return <Suspense fallback={<LivePicture item={item} entry={entry} />}><ModelView blob={asset.blob} title={entry.title} fallback={<LivePicture item={item} entry={entry} />} /></Suspense>;
  if (entry.type === "film") return <video src={asset.url} poster={poster.url || undefined} controls={controls} preload="metadata" playsInline />;
  if (entry.type === "sound") return <audio src={asset.url} controls={controls} preload="metadata" />;
  return <img src={asset.url} alt={entry.title} />;
}
