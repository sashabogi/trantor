import { useState } from "react";
import { openRefusal, type OpenRefusal } from "../../../features/chat/openRefusal";
import { orchestratorOpen } from "../../../features/workspace/herdr";

/** Resume an interrupted session and keep why it was refused, for the place that was clicked (#18233). */
export function useResume(onOpen: (project: string) => void) {
  const [opening, setOpening] = useState("");
  const [refused, setRefused] = useState<{ project: string; refusal: OpenRefusal } | null>(null);
  const resume = async (project: string) => {
    if (opening) return;
    setOpening(project); setRefused(null);
    try { await orchestratorOpen(project); onOpen(project); }
    catch (error) { setRefused({ project, refusal: openRefusal(error instanceof Error ? error.message : String(error)) }); }
    finally { setOpening(""); }
  };
  const broughtIn = () => { if (refused) onOpen(refused.project); setRefused(null); };
  return { opening, refused, resume, broughtIn };
}
