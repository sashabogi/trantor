// A command that changes something is never cut short (slow_work.rs). When one takes long this
// says what still runs; the place that started it shows the result.
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";

type News = { id: number; text: string; running: boolean };

export function SlowWork() {
  const [work, setWork] = useState<News[]>([]);
  useEffect(() => {
    const off = listen<News>("slow-work", ({ payload }) => {
      setWork(now => [...now.filter(w => w.id !== payload.id), ...(payload.running ? [payload] : [])]);
    });
    off.catch(() => {});
    return () => { off.then(stop => stop()).catch(() => {}); };
  }, []);
  if (!work.length) return null;
  return (
    <div role="status" data-slow-work className="flex shrink-0 flex-col border-b border-[var(--v2-edge)] bg-[var(--v2-sunken)] px-4 py-1.5 text-v2-body text-[var(--v2-text-2)]">
      {work.map(w => <span key={w.id}>{w.text}. You can go on working.</span>)}
    </div>
  );
}
