import { createContext, useContext, useEffect, useState } from "react";
import { Eye } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveApi } from "./api";
import type { LiveItem } from "./model";
import { displayEntries } from "./model";
import { LiveFiles } from "./files";
import { LiveFilesContext, LivePicture } from "./LiveAsset";
export const LiveChatContext = createContext<{ project: string; item?: LiveItem; api: LiveApi; shown: boolean; visible: boolean; open: () => void } | null>(null);
export function LiveChatSign({ project }: { project: string }) {
  const live = useContext(LiveChatContext);
  const [held, setHeld] = useState<{ api: LiveApi; files: LiveFiles } | null>(null);
  const api = live?.api;
  const visible = live?.visible;
  useEffect(() => {
    if (!api || !visible) return;
    const files = new LiveFiles(api.file, 4 * 1024 * 1024);
    setHeld({ api, files });
    return () => files.dispose();
  }, [api, visible]);
  if (!live || live.project !== project || !live.item || !visible) return null;
  return <LiveFilesContext.Provider value={held && held.api === api ? held.files : null}><button className="live-sign" onClick={live.open}>
    <span className="live-sign-picture"><LivePicture item={live.item} entry={displayEntries(live.item).slice(-1)[0]} /></span>
    <span><small><Icon icon={Eye} size={12} /> Live</small><strong>{live.item.title}</strong><small>{live.item.step}</small></span>
    <span>{live.shown ? "Showing in Live" : "Watch"}</span>
  </button></LiveFilesContext.Provider>;
}
