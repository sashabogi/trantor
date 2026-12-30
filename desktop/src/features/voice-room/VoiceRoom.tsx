import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useEscape } from "../../v2/ui/useEscape";
import type { HubClient } from "../../shared/api/client";
import { NearView } from "../live/LiveThumb";
import { ROOM } from "./pictures";
import { RingNames } from "./RingNames";
import { RoomPanels, type OpenFromRoom } from "./RoomPanels";
import type { WorkingProject } from "./roomData";
import type { Part } from "./roomRenderer";
import { SAMPLE } from "./sentence";
import { MEASURE_SECONDS, speedOf, type Speed } from "./speed";
import { SpeedReadout, type Sizes } from "./SpeedReadout";
import { useRoom } from "./useRoom";
import { useRoomData } from "./useRoomData";
import { useSmallWindow } from "./useSmallWindow";
import "./voice-room.css";

/** Counts pictures for the readout; nothing here runs unless it is asked for. */
function useSpeed(on: boolean, canvas: RefObject<HTMLCanvasElement | null>) {
  const count = useRef(0), taken = useRef<{ gaps: number[]; works: number[]; delays: number[] } | null>(null);
  const [now, setNow] = useState(0), [sizes, setSizes] = useState<Sizes | null>(null), [result, setResult] = useState<Speed | null>(null), [measuring, setMeasuring] = useState(false);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => {
      setNow(count.current); count.current = 0;
      setSizes({ canvas: canvas.current?.width ?? 0, width: window.innerWidth, height: window.innerHeight, density: window.devicePixelRatio });
    }, 1000);
    return () => clearInterval(timer);
  }, [on, canvas]);
  const onPicture = (gap: number, work: number, behind: number | null) => { count.current++; taken.current?.gaps.push(gap); taken.current?.works.push(work); if (behind !== null) taken.current?.delays.push(behind); };
  const begin = () => { taken.current = { gaps: [], works: [], delays: [] }; setResult(null); setMeasuring(true); };
  const finish = () => { setResult(taken.current && speedOf(taken.current.gaps, taken.current.works, taken.current.delays)); taken.current = null; setMeasuring(false); };
  return { now, sizes, result, measuring, onPicture, begin, finish };
}

const NOBODY: WorkingProject[] = [];
/** The ring is drawn, so it needs the numbers behind the project colours of the theme. */
function useParts(projects: WorkingProject[], dialog: RefObject<HTMLElement | null>): Part[] {
  const [parts, setParts] = useState<Part[]>([]);
  useEffect(() => {
    const theme = dialog.current && getComputedStyle(dialog.current);
    setParts(projects.map(({ color, minutes }) => {
      const hex = theme?.getPropertyValue(color.slice(4, -1)).trim() ?? "";
      const part = (at: number) => /^#[\da-f]{6}$/i.test(hex) ? parseInt(hex.slice(at, at + 2), 16) / 255 : .8;
      return { color: [part(1), part(3), part(5)], minutes: minutes ?? 0 };
    }));
  }, [projects, dialog]);
  return parts;
}
/** What stands under the ball at rest. Null is a number the hub has not said yet. */
export const waiting = (count: number | null, silent: boolean) => silent || count === null ? "What waits for you isn't known now" : count === 0 ? "Nothing waits for you" : count === 1 ? "One thing waits for you" : `${count} things wait for you`;

export type VoiceRoomProps = { client: HubClient; states: Record<string, string>; needsYou: number | null; speed?: boolean; onOpen: OpenFromRoom; onClose: () => void };
export function VoiceRoom({ client, states, needsYou, speed = false, onOpen, onClose }: VoiceRoomProps) {
  const dialog = useRef<HTMLDialogElement>(null), canvas = useRef<HTMLCanvasElement>(null), timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const readout = useSpeed(speed, canvas);
  const data = useRoomData(client, states), projects = data.projects.state === "known" ? data.projects.value : NOBODY;
  const room = useRoom(canvas, SAMPLE.url, useParts(projects, dialog), readout.onPicture);
  const speaking = room.state === "speaking", small = useSmallWindow();
  useEscape(onClose, true, 10);
  useLayoutEffect(() => {
    const shown = dialog.current;
    shown?.showModal();
    return () => { clearTimeout(timer.current); shown?.close(); };
  }, []);
  const stop = () => { clearTimeout(timer.current); if (readout.measuring) readout.finish(); room.stop(); };
  const measure = async () => {
    if (!await room.play(true)) return;
    readout.begin();
    timer.current = setTimeout(() => { readout.finish(); room.stop(); }, MEASURE_SECONDS * 1000);
  };
  return <dialog ref={dialog} className="voice-room" data-state={room.state} data-small={small} aria-label="The room" onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="voice-back" aria-hidden="true"><img src={ROOM.rest} alt="" /><img className="voice-louder" src={ROOM.speaking} alt="" /></div>
    <div className="voice-drag" data-tauri-drag-region />
    <div className="voice-stage">
    <NearView root={dialog}><RoomPanels data={data} small={small} onOpen={onOpen} /></NearView>
    <canvas ref={canvas} className="voice-ball" aria-hidden="true" />
    <RingNames projects={projects} onOpen={onOpen} />
    <div className="voice-words">
      <p className="voice-sentence" key={room.state === "rest" ? "rest" : "said"} data-rest={room.state === "rest"}>{room.state === "rest" ? waiting(needsYou, data.silent) : SAMPLE.text}</p>
      <p className="voice-note">{room.state === "stopped" ? "Stopped" : room.state === "speaking" ? "Sample recording" : ""}</p>
      <div className="voice-buttons">
        <button type="button" autoFocus aria-disabled={speaking} onClick={() => { if (!speaking) void room.play(); }}>Play</button>
        <button type="button" aria-disabled={!speaking} onClick={() => { if (speaking) stop(); }}>Stop</button>
      </div>
      {room.failed && <p role="alert" className="voice-note">The ball can't be drawn here. {room.failed}</p>}
      {room.silent && <p role="alert" className="voice-note">The sound did not play. {room.silent}</p>}
    </div>
    </div>
    <button type="button" className="voice-close" onClick={onClose}>Close</button>
    {speed && <SpeedReadout now={readout.now} sizes={readout.sizes} result={readout.result} measuring={readout.measuring} onMeasure={() => void measure()} />}
  </dialog>;
}
