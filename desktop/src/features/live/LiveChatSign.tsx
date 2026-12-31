import { createContext, useContext, useEffect, useState } from "react";
import { Eye, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveApi } from "./api";
import type { LiveItem } from "./model";
import { displayEntries, isActive, quietText } from "./model";
import { LiveFiles } from "./files";
import { LiveFilesContext, LivePicture } from "./LiveAsset";
export const LiveChatContext = createContext<{ project: string; item?: LiveItem; api: LiveApi; shown: boolean; visible: boolean; open: (id?: string) => void; dismiss: (id: string) => void } | null>(null);
export function LiveChatSign({ project }: { project: string }) {
  const live = useContext(LiveChatContext);
  const [held, setHeld] = useState<{ api: LiveApi; files: LiveFiles } | null>(null);
  const api = live?.api;
  const visible = live?.visible;
  useEffect(() => {
    if (!api || !visible) return;
    const files = new LiveFiles(api.file);
    setHeld({ api, files });
    return () => files.dispose();
  }, [api, visible]);
  if (!live || live.project !== project || !live.item || !visible) return null;
  const item = live.item, running = item.state === "running";
  return <LiveFilesContext.Provider value={held && held.api === api ? held.files : null}><div className="live-sign-row">
    <button className="live-sign" onClick={() => live.open(item.id)}>
      <span className="live-sign-picture"><LivePicture item={item} entry={displayEntries(item).slice(-1)[0]} /></span>
      <span><small><Icon icon={Eye} size={12} /> Live</small><strong title={item.title}>{item.title}</strong><small>{running ? quietText(item) || item.step : item.state === "done" ? "Finished" : "Stopped"}</small></span>
      <span>{live.shown ? "Showing in Live" : isActive(item) ? "Watch" : "Look"}</span>
    </button>
    <button className="live-sign-close" aria-label={`Close ${item.title}`} title="Close. You still find it in Live." onClick={() => live.dismiss(item.id)}><Icon icon={X} size={14} /></button>
  </div></LiveFilesContext.Provider>;
}
