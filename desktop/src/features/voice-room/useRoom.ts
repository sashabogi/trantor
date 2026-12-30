import { useEffect, useRef, useState, type RefObject } from "react";
import { createPlayer, type Player, type Playing } from "./player";
import { createRoomLoop, type LoopOptions, type RoomLoop, type RoomState } from "./roomLoop";
import { createRoomRenderer, type Part } from "./roomRenderer";
import { GLASS } from "./pictures";

/** On a display with 1 pixel per point the thin bars show steps, so every display gets 2. */
const DENSITY = 2;
type OnPicture = NonNullable<LoopOptions["onPicture"]>;
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

async function readGlass(): Promise<[HTMLImageElement, HTMLImageElement]> {
  const read = async (url: string) => { const image = new Image(); image.src = url; await image.decode(); return image; };
  return Promise.all([read(GLASS.rest), read(GLASS.speaking)]);
}

/** Draws into the canvas for as long as it is on screen, and draws again after the graphics card was lost. */
function useLoop(canvas: RefObject<HTMLCanvasElement | null>, parts: Part[], onPicture: OnPicture) {
  const loop = useRef<RoomLoop | null>(null), report = useRef(onPicture), ring = useRef(parts);
  const [failed, setFailed] = useState(""), [attempt, setAttempt] = useState(0);
  report.current = onPicture;
  useEffect(() => {
    const surface = canvas.current;
    if (!surface) return;
    let renderer: ReturnType<typeof createRoomRenderer> = null;
    try { renderer = createRoomRenderer(surface); setFailed(renderer ? "" : "WebGL 2 is not available."); } catch (error) { setFailed(error instanceof Error ? error.message : String(error)); }
    const lost = (event: Event) => event.preventDefault(), back = () => setAttempt(count => count + 1);
    surface.addEventListener("webglcontextlost", lost); surface.addEventListener("webglcontextrestored", back);
    const made = renderer, running = made && createRoomLoop(made, { still: calm, onPicture: (...figures) => report.current(...figures) });
    loop.current = running;
    running?.setParts(ring.current);
    let alive = true;
    // Without the pictures the ball stands on black; the room is still there to use.
    void readGlass().then(glass => { if (alive && made) { made.setGlass(...glass); running?.refresh(); } }).catch(() => {});
    const fit = () => { made?.resize(Math.max(2, Math.round(surface.clientWidth * DENSITY))); running?.refresh(); };
    const watch = new ResizeObserver(fit), motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    fit(); watch.observe(surface); motion.addEventListener("change", fit);
    return () => {
      alive = false; watch.disconnect(); motion.removeEventListener("change", fit); surface.removeEventListener("webglcontextlost", lost); surface.removeEventListener("webglcontextrestored", back);
      running?.dispose(); made?.dispose(); loop.current = null;
    };
  }, [canvas, attempt]);
  useEffect(() => { ring.current = parts; loop.current?.setParts(parts); }, [parts]);
  return { loop, failed };
}

/** The room's one voice and one picture. */
export function useRoom(canvas: RefObject<HTMLCanvasElement | null>, url: string, parts: Part[], onPicture: OnPicture) {
  const { loop, failed } = useLoop(canvas, parts, onPicture);
  const player = useRef<Player | null>(null), playing = useRef<Playing | null>(null), turn = useRef(0);
  const [state, setState] = useState<RoomState>("rest"), [silent, setSilent] = useState("");
  useEffect(() => () => { turn.current++; player.current?.close(); player.current = null; }, [url]);
  /** True once the sentence is heard. */
  const play = async (again = false): Promise<boolean> => {
    const mine = ++turn.current;
    setSilent(""); setState("speaking");
    try {
      const next = await (player.current ??= createPlayer(url)).play({ again, onEnd: () => { if (mine === turn.current) { playing.current = null; loop.current?.rest(); setState("rest"); } } });
      if (mine !== turn.current) { next.stop(); return false; }
      playing.current = next; loop.current?.speak(next);
      return true;
    } catch (error) {
      if (mine === turn.current) { setSilent(error instanceof Error ? error.message : String(error)); loop.current?.rest(); setState("rest"); }
      return false;
    }
  };
  const stop = () => { turn.current++; playing.current?.stop(); playing.current = null; loop.current?.stop(); setState("stopped"); };
  return { state, failed, silent, play, stop };
}
