import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Box, Film, Globe, Image, TrendingUp } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveApi } from "./api";
import { LiveFiles } from "./files";
import { filmUrl, keepThumb, smallStill, stillOf, thumbOf } from "./filmThumbs";
import { PREVIEW_FILM } from "./LiveAsset";
import { previewOf } from "./library";
import type { LiveEntry } from "./model";
import { useDocumentVisible, whenInSight } from "./sight";

const EDGE = 640, HIGH = 400, NEAR = "300px", AT_ONCE = 4;
type Watch = (node: Element, tell: (near: boolean) => void) => () => void;
const Nearness = createContext<Watch | null>(null);
/** Watches what comes near the visible part of a scrolling list, with one observer for all of it. */
export function NearView({ root, children }: { root: RefObject<HTMLElement | null>; children: ReactNode }) {
  const kept = useRef<{ observer: IntersectionObserver; tell: Map<Element, (near: boolean) => void> } | null>(null);
  const watch = useMemo<Watch>(() => (node, tell) => {
    if (!kept.current) {
      const told = new Map<Element, (near: boolean) => void>();
      kept.current = { tell: told, observer: new IntersectionObserver(seen => { for (const one of seen) told.get(one.target)?.(one.isIntersecting); }, { root: root.current, rootMargin: `${NEAR} 0px` }) };
    }
    const { observer, tell: told } = kept.current;
    told.set(node, tell); observer.observe(node);
    return () => { told.delete(node); observer.unobserve(node); };
  }, [root]);
  useEffect(() => () => { kept.current?.observer.disconnect(); kept.current = null; }, []);
  return <Nearness.Provider value={watch}>{children}</Nearness.Provider>;
}
export function useNear<T extends Element>() {
  const watch = useContext(Nearness), node = useRef<T>(null);
  const [near, setNear] = useState(false);
  useEffect(() => watch && node.current ? watch(node.current, setNear) : undefined, [watch]);
  return { node, near };
}

let running = 0;
const waiting: (() => void)[] = [];
/** A fast scroll passes many pictures; only a few load at once, and none that left the view meanwhile. */
async function inTurn(wanted: () => boolean, load: () => Promise<void>) {
  if (running >= AT_ONCE) await new Promise<void>(resolve => waiting.push(resolve));
  running++;
  try { if (wanted()) await load(); } finally { running--; waiting.shift()?.(); }
}

const BARS = [6, 6, 7, 6, 7, 8, 11, 14, 18, 22, 19, 17, 24, 20, 17, 15, 11, 8, 6];
export const SoundBars = () => <svg className="live-bars" viewBox="0 0 114 40" aria-hidden="true">{BARS.map((height, i) => <rect key={i} x={i * 6 + 1} y={20 - height / 2} width="3" height={height} rx="1.5" />)}</svg>;
const iconFor = (entry: LiveEntry | null | undefined, kind?: string) => entry?.type === "film" ? Film : entry?.type === "image" ? Image : entry?.type === "model" || kind === "model" ? Box : kind === "page" ? Globe : TrendingUp;

const sourceOf = (entry?: LiveEntry | null, poster?: LiveEntry | null) =>
  entry?.type === "image" ? entry : poster ?? (entry?.type === "film" && entry.size <= PREVIEW_FILM ? entry : null);

type Props = { api: LiveApi; project: string; id: string; entry?: LiveEntry | null; poster?: LiveEntry | null; kind?: string; files?: number; eager?: boolean };
/** A small still that loads when it comes into view and is let go when it leaves. A film without a still yet goes with the window too. The name stands beside it, so it is silent for a screen reader. */
export function LiveThumb({ api, project, id, entry, poster, kind, files = 0, eager }: Props) {
  const { node, near: close } = useNear<HTMLSpanElement>(), visible = useDocumentVisible();
  const source = sourceOf(entry, poster), fallback = !source && !entry && files > 0;
  const key = source ? `library/${project}/${id}/${source.sha256}` : fallback ? `library/${project}/${id}/files/${files}` : "";
  const near = (eager || close) && (visible || source?.type !== "film" || !!thumbOf(key));
  const [held, setHeld] = useState({ key: "", url: "", film: false, sound: false });
  const free = useRef(() => {});
  useEffect(() => {
    if (!near || !key) return;
    const known = thumbOf(key);
    if (known) { setHeld({ key, url: known, film: false, sound: false }); return; }
    let alive = true;
    const loader = new LiveFiles(api.file, undefined, whenInSight);
    free.current = () => loader.dispose();
    const show = (url: string, film: boolean, sound = false) => { if (alive && (url || sound)) setHeld({ key, url, film, sound }); };
    const loadImage = async (picked: LiveEntry, extraKey = "") => {
      const url = await loader.get(project, id, picked), still = await smallStill(await loader.getBlob(project, id, picked), HIGH);
      if (still) { keepThumb(key, still); if (extraKey) keepThumb(extraKey, still); }
      show(still ?? url, false);
      if (still) loader.dispose();
    };
    const loadFilm = (picked: LiveEntry) => {
      const film = filmUrl(api, project, id, picked, () => alive);
      free.current = film.dispose;
      void film.url.then(url => show(url, true)).catch(() => { /* The icon of its kind stays. */ });
    };
    if (source) {
      if (source.type === "film") loadFilm(source);
      else void inTurn(() => alive, () => loadImage(source)).catch(() => { /* The icon of its kind stays. */ });
    } else void inTurn(() => alive, async () => {
      const full = await api.item(project, id);
      if (!alive || !full) return;
      const picked = previewOf({ current: null, poster: null }, full), target = sourceOf(picked.entry, picked.poster);
      if (!target) { if (picked.entry?.type === "sound") show("", false, true); return; }
      const targetKey = `library/${project}/${id}/${target.sha256}`, cached = thumbOf(targetKey);
      if (cached) { keepThumb(key, cached); show(cached, false); return; }
      if (target.type === "film") { if (visible) loadFilm(target); return; }
      await loadImage(target, targetKey);
    }).catch(() => { /* The icon of its kind stays. */ });
    return () => { alive = false; free.current(); setHeld({ key: "", url: "", film: false, sound: false }); };
  }, [api, project, id, key, near]);
  // The small still replaces the film, which is then let go.
  const shrink = (shown: HTMLVideoElement) => {
    const still = stillOf(shown, EDGE);
    if (still) { keepThumb(key, still); setHeld({ key, url: still, film: false, sound: false }); free.current(); }
  };
  const url = near && held.key === key ? held.url : "", sound = near && held.key === key && held.sound;
  // A picture has nothing to say until its pixels arrive, so the frame stays empty; other kinds keep their mark.
  const holdIcon = !url && entry?.type !== "image" && !sound;
  return <span ref={node} className="live-still" aria-hidden="true">
    {holdIcon ? entry?.type === "sound" || sound ? <SoundBars /> : <Icon icon={iconFor(entry, kind)} size={20} />
      : held.film ? <video src={`${url}#t=0.1`} muted playsInline preload="auto" onSeeked={e => shrink(e.currentTarget)} /> : <img src={url} alt="" decoding="async" />}
  </span>;
}
