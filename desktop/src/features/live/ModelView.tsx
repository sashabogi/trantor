import { useEffect, useRef, useState } from "react";
import type { ModelScene } from "./modelScene";
export default function ModelView({ blob, title, fallback }: { blob: Blob; title: string; fallback: React.ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<ModelScene | null>(null);
  const [failed, setFailed] = useState(false);
  const [angle, setAngle] = useState(0);
  useEffect(() => {
    let alive = true;
    const abort = new AbortController();
    setFailed(false);
    void import("./modelScene").then(module => module.mountModel(host.current!, blob, abort.signal, () => { if (alive) setFailed(true); })).then(next => {
      if (!alive) next.dispose(); else scene.current = next;
    }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; abort.abort(); scene.current?.dispose(); scene.current = null; };
  }, [blob]);
  const turn = (degrees: number) => { setAngle(degrees); scene.current?.turn(degrees); };
  return <div className="live-model">
    <div ref={host} className="live-canvas" role="img" aria-label={title} />
    {failed ? <div className="live-model-fallback">{fallback}<p>This model cannot turn here. Here is its picture.</p></div> :
      <div className="live-turn"><label>Turn <input aria-label="Turn model" type="range" min="0" max="360" value={angle} onChange={e => turn(Number(e.target.value))} /></label>
        <button onClick={() => turn(0)}>Front</button><button onClick={() => turn(90)}>Side</button><button onClick={() => turn(180)}>Back</button></div>}
  </div>;
}
