import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useRef, useState, type CSSProperties } from "react";
import { LoaderCircle } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { FileState, LiveFiles, Mp4Index } from "./files";
import { LIVE_MEDIA_EVENT, LIVE_PLAY_ERROR_EVENT, registerMediaRetry } from "./LivePlayer";
import { posterOf, type LiveEntry, type LiveItem } from "./model";
import { useDocumentVisible } from "./sight";

const ModelView = lazy(() => import("./ModelView"));
export const LiveFilesContext = createContext<LiveFiles | null>(null);

const EMPTY: FileState = { url: "", blob: null, loaded: 0, playable: 0, total: 0, percent: 0, loading: false, complete: false, index: "unknown", error: "" };

function sizeText(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function useAsset(item: LiveItem, entry?: LiveEntry) {
  const files = useContext(LiveFilesContext);
  const [attempt, setAttempt] = useState(0);
  const key = entry ? `${item.project}/${item.id}/${entry.id}/${entry.sha256}` : "";
  const [held, setHeld] = useState<FileState & { key: string; attempt: number }>({ ...EMPTY, key: "", attempt: 0 });
  const retry = useCallback(() => setAttempt(n => n + 1), []);
  const refresh = useCallback(() => (entry && files ? files.refreshPlayable(item.project, item.id, entry) : null), [files, item.project, item.id, entry]);

  useEffect(() => {
    let alive = true;
    if (!entry || !files) return;
    const free = files.use(item.project, item.id, entry);
    const unsub = files.subscribe(item.project, item.id, entry, next => { if (alive) setHeld({ ...next, key, attempt }); });
    const cached = files.peek(item.project, item.id, entry);
    setHeld({ ...(cached ?? { ...EMPTY, total: entry.size, loading: true }), key, attempt });
    void Promise.all([files.get(item.project, item.id, entry), files.getBlob(item.project, item.id, entry)]).then(([url, blob]) => {
      if (alive) setHeld(prev => ({ ...prev, key, attempt, url, blob, loaded: entry.size, playable: entry.size, total: entry.size, percent: 100, loading: false, complete: true, error: "" }));
    }).catch(error => {
      if (alive) setHeld(prev => ({ ...prev, key, attempt, url: "", blob: null, playable: 0, loading: false, complete: false, error: String(error.message || error) }));
    });
    return () => { alive = false; unsub(); free(); };
  }, [files, key, attempt, item.project, item.id, entry]);

  const current = held.key === key && held.attempt === attempt
    ? held
    : entry && files
      ? files.peek(item.project, item.id, entry) ?? { ...EMPTY, total: entry.size, loading: true }
      : EMPTY;
  return { ...current, retry, refresh };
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

type FilmProps = { url: string; poster: string; controls: boolean; loading: boolean; percent: number; index: Mp4Index; loaded: number; playable: number; total: number; onNeedMore: () => void };
/** The player takes the film's own shape. A poster of another shape would put an upright film in a wide frame, so then the film's first frame stands in. */
function LiveFilm({ url, poster, controls, loading, percent, index, loaded, playable, total, onNeedMore }: FilmProps) {
  const [film, setFilm] = useState(0);
  const [picture, setPicture] = useState({ url: "", ratio: 0 });
  const wrapRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const prevUrlRef = useRef(url);
  const lastTimeRef = useRef(0);
  const wantPlayRef = useRef(false);
  const resumeRef = useRef<{ time: number; play: boolean } | null>(null);
  const exchangingRef = useRef(false);
  const seekingToRef = useRef<number | null>(null);
  const hasPlayedRef = useRef(false);
  const waitingMoreRef = useRef(false);
  const srcRef = useRef<{ url: string; src: string }>({ url: "", src: "" });

  if (prevUrlRef.current !== url) {
    const node = videoRef.current;
    const wantPlay = wantPlayRef.current || node?.dataset.liveWantPlay === "1";
    const curTime = resumeRef.current ? resumeRef.current.time : (lastTimeRef.current || node?.currentTime || 0);
    resumeRef.current = { time: curTime, play: (resumeRef.current?.play ?? false) || wantPlay };
    exchangingRef.current = true;
    seekingToRef.current = null;
    hasPlayedRef.current = false;
    if (node) node.dataset.liveExchanging = "1";
    prevUrlRef.current = url;
    waitingMoreRef.current = false;
  }

  useEffect(() => {
    if (waitingMoreRef.current && loading && !exchangingRef.current && !resumeRef.current) onNeedMore();
  }, [loaded, loading, onNeedMore]);

  useEffect(() => {
    wrapRef.current?.dispatchEvent(new CustomEvent(LIVE_MEDIA_EVENT, { bubbles: true }));
  }, [loading, percent, index]);

  useEffect(() => {
    if (!poster) return;
    const image = new Image();
    image.onload = () => setPicture({ url: poster, ratio: image.naturalWidth / image.naturalHeight });
    image.src = poster;
    return () => { image.onload = null; };
  }, [poster]);

  const finishExchange = (node: HTMLVideoElement) => {
    exchangingRef.current = false;
    seekingToRef.current = null;
    delete node.dataset.liveExchanging;
  };
  const safeSeconds = (duration: number) =>
    loading && Number.isFinite(duration) && duration > 0 && total > 0 && playable > 0 && playable < total
      ? (playable / total) * duration * 0.7
      : Infinity;

  const ratio = picture.url === poster ? picture.ratio : 0;
  const shown = poster && !(film && ratio && Math.abs(ratio / film - 1) > .05) ? poster : "";
  // SAFETY: a custom property is valid CSS that React's style type does not name.
  const style = film ? { "--film-shape": film } as CSSProperties : undefined;
  // Choose the src once per url so time, cover, or shape changes never reload the video.
  if (srcRef.current.url !== url) {
    const resume = resumeRef.current;
    const plain = Boolean(shown || resume?.play || (resume?.time ?? 0) > 0 || lastTimeRef.current > 0);
    srcRef.current = { url, src: plain ? url : `${url}#t=0.1` };
  }
  const src = srcRef.current.src;

  return <div ref={wrapRef} className="live-film-wrap" data-live-media={loading ? "partial" : "ready"} data-live-percent={String(percent)} data-live-index={index}>
    <video ref={videoRef} src={src} poster={shown || undefined} style={style} controls={controls} preload="metadata" playsInline
      onPlay={() => { wantPlayRef.current = true; }}
      onPlaying={event => {
        hasPlayedRef.current = true;
        waitingMoreRef.current = false;
        if (!resumeRef.current) finishExchange(event.currentTarget);
      }}
      onPause={event => {
        if (exchangingRef.current || resumeRef.current) return;
        if (loading && event.currentTarget.ended) return;
        wantPlayRef.current = false;
      }}
      onSeeking={event => {
        const target = seekingToRef.current;
        if (!resumeRef.current && target !== null && Math.abs(event.currentTarget.currentTime - target) > 0.5) finishExchange(event.currentTarget);
      }}
      onSeeked={event => { if (!resumeRef.current) finishExchange(event.currentTarget); }}
      onDurationChange={event => { if (exchangingRef.current || resumeRef.current) event.stopPropagation(); }}
      onTimeUpdate={event => {
        const node = event.currentTarget;
        if (resumeRef.current) { event.stopPropagation(); return; }
        if (seekingToRef.current !== null) {
          if (node.currentTime < seekingToRef.current - 0.25) { event.stopPropagation(); return; }
          finishExchange(node);
        }
        lastTimeRef.current = node.currentTime;
        if (loading && !exchangingRef.current && node.currentTime >= safeSeconds(node.duration)) {
          waitingMoreRef.current = true;
          onNeedMore();
        }
      }}
      onWaiting={event => {
        const node = event.currentTarget;
        if (!loading || exchangingRef.current || resumeRef.current) return;
        if (hasPlayedRef.current || node.currentTime >= safeSeconds(node.duration)) {
          waitingMoreRef.current = true;
          onNeedMore();
        }
      }}
      onStalled={() => {
        if (loading && !exchangingRef.current && !resumeRef.current && hasPlayedRef.current) {
          waitingMoreRef.current = true;
          onNeedMore();
        }
      }}
      onEnded={event => {
        if (exchangingRef.current || resumeRef.current) { event.stopPropagation(); return; }
        if (loading) {
          const duration = event.currentTarget.duration;
          if (!Number.isFinite(duration) || event.currentTarget.currentTime < duration - 0.5) {
            event.stopPropagation();
            waitingMoreRef.current = true;
            onNeedMore();
            return;
          }
        }
        wantPlayRef.current = false;
      }}
      onLoadedMetadata={event => {
        const node = event.currentTarget;
        if (node.videoWidth && node.videoHeight) {
          setFilm(node.videoWidth / node.videoHeight);
          // SAFETY: the loaded film plays inside the detail notes box, an HTMLElement container.
          const hostBox = (node.closest(".live-notes-box") ?? node.closest(".live-stage")) as HTMLElement | null;
          hostBox?.style.setProperty("--live-ar", `${node.videoWidth} / ${node.videoHeight}`);
        }
        const pending = resumeRef.current;
        if (pending) {
          resumeRef.current = null;
          const target = pending.time > 0 ? (Number.isFinite(node.duration) ? Math.min(pending.time, node.duration) : pending.time) : 0;
          if (target > 0) {
            seekingToRef.current = target;
            node.currentTime = target;
            lastTimeRef.current = target;
          } else {
            finishExchange(node);
          }
          if (pending.play && node.dataset.liveWantPlay !== "0") {
            wantPlayRef.current = true;
            const resumeSrc = node.getAttribute("src");
            void node.play().catch(() => {
              if (node.getAttribute("src") !== resumeSrc || resumeRef.current) return;
              wantPlayRef.current = false;
              node.dataset.liveWantPlay = "0";
              finishExchange(node);
              node.dispatchEvent(new CustomEvent(LIVE_PLAY_ERROR_EVENT, { bubbles: true }));
            });
          }
        }
      }} />
    {loading && controls && <div className="live-film-badge" role="status"><Icon icon={LoaderCircle} size={14} className="live-spin" /> Loading… {percent}%</div>}
  </div>;
}

function MediaState({ kind, poster, asset }: { kind: "film" | "sound"; poster: string; asset: ReturnType<typeof useAsset> }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = hostRef.current;
    registerMediaRetry(node, asset.error ? asset.retry : null);
    node?.dispatchEvent(new CustomEvent(LIVE_MEDIA_EVENT, { bubbles: true }));
    return () => registerMediaRetry(node, null);
  }, [asset.error, asset.loading, asset.percent, asset.index, asset.retry]);

  if (asset.error) {
    return <div ref={hostRef} className="live-film-state live-film-error" role="alert" data-live-media="error" data-live-error={asset.error}>
      {poster && <img src={poster} alt="" className="live-film-poster" />}
      <div className="live-film-message">
        <p>{asset.error}</p>
        <button type="button" onClick={asset.retry}>Try again</button>
      </div>
    </div>;
  }

  return <div ref={hostRef} className="live-film-state live-film-loading" role="status" data-live-media="loading" data-live-percent={String(asset.percent)} data-live-index={asset.index}>
    {poster && <img src={poster} alt="" className="live-film-poster" />}
    <div className="live-film-message">
      <p><Icon icon={LoaderCircle} size={16} className="live-spin" /> Loading {kind}… {asset.percent}%</p>
      <progress value={asset.percent} max={100} aria-label={`Loading ${kind}`} />
      {asset.index === "end" && <small>This film’s index is at the end, so it plays once loaded.</small>}
      {asset.index === "none" && kind === "film" && <small>Plays once loaded.</small>}
      {asset.index !== "end" && asset.index !== "none" && asset.total > 0 && <small>{sizeText(asset.loaded)} of {sizeText(asset.total)}</small>}
    </div>
  </div>;
}

export function LiveAsset({ item, entry, controls = true }: { item: LiveItem; entry: LiveEntry; controls?: boolean }) {
  const usdz = entry.type === "model" && /\.usdz$/i.test(entry.name);
  const asset = useAsset(item, usdz ? undefined : entry);
  const poster = useAsset(item, entry.type === "image" ? undefined : posterOf(item, entry));
  const entryKey = `${item.project}/${item.id}/${entry.id}/${entry.sha256}`;

  if (entry.type === "film" || entry.type === "sound") {
    if (asset.error || !asset.url) return <MediaState kind={entry.type} poster={poster.url} asset={asset} />;
    if (entry.type === "film") return <LiveFilm key={entryKey} url={asset.url} poster={poster.url} controls={controls} loading={asset.loading} percent={asset.percent} index={asset.index} loaded={asset.loaded} playable={asset.playable} total={asset.total} onNeedMore={asset.refresh} />;
    return <audio src={asset.url} controls={controls} preload="metadata" data-live-media="ready" data-live-percent="100" data-live-index="none" />;
  }
  // A lost file without a picture of its own has nothing to show in its place.
  if (asset.error && (entry.type === "image" || !posterOf(item, entry))) return <p role="alert" className="live-empty">This file could not open. Look at another version, or ask for this one again.</p>;
  if (usdz || asset.error) return <div className="live-fallback"><LivePicture item={item} entry={entry} /><p>{usdz ? "This model is available as a picture here." : "This file could not open. Here is its picture."}</p></div>;
  if (!asset.url) return <LivePicture item={item} entry={entry} />;
  if (entry.type === "model" && asset.blob) return <Suspense fallback={<LivePicture item={item} entry={entry} />}><ModelView blob={asset.blob} title={entry.title} fallback={<LivePicture item={item} entry={entry} />} /></Suspense>;
  return <img src={asset.url} alt={entry.title} onLoad={event => {
    const img = event.currentTarget;
    if (!img.naturalWidth || !img.naturalHeight) return;
    // SAFETY: the picture renders inside the detail stage or notes box, both HTMLElement containers.
    const hostBox = (img.closest(".live-notes-box") ?? img.closest(".live-stage")) as HTMLElement | null;
    hostBox?.style.setProperty("--live-ar", `${img.naturalWidth} / ${img.naturalHeight}`);
  }} />;
}
