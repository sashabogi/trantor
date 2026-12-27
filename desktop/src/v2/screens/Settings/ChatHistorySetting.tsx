import { invoke } from "@tauri-apps/api/core";
import { useRef, useState } from "react";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Toggle } from "../../ui/Toggle";
import { ConfigField, type CrewConfigApi } from "./CrewConfigControls";

export function ChatHistorySetting({ api, project }: { api: CrewConfigApi; project: string }) {
  return <ConfigField api={api} setting="history.enabled" title="Chat history"
    description="Trantor keeps a searchable copy of your chats on this Mac, so you can still read them after the agent's own app deletes them.">
    {(entry, busy, write) => <div className="flex flex-wrap items-center justify-between gap-3">
      <Toggle label="Keep past chats for search" on={entry.value === true}
        disabledReason={busy ? "Saving…" : null} onToggle={() => write(!entry.value)} />
      <DeleteSavedChats key={project} project={project} />
    </div>}
  </ConfigField>;
}

function DeleteSavedChats({ project }: { project: string }) {
  const pending = useRef(false);
  const [confirm, setConfirm] = useState(false);
  const [state, setState] = useState<"idle" | "busy" | "deleted" | "error">("idle");
  const remove = async () => {
    if (!project || pending.current) return;
    pending.current = true;
    setState("busy");
    try {
      await invoke("history_forget", { project });
      setState("deleted");
      setConfirm(false);
    } catch {
      setState("error");
    } finally {
      pending.current = false;
    }
  };
  const busy = state === "busy";
  const close = () => { if (!pending.current) setConfirm(false); };
  return <>
    <Button variant="danger" disabledReason={project ? null : "Open a project to delete its saved chats."}
      onClick={() => { setState("idle"); setConfirm(true); }}>Delete saved chats</Button>
    {state === "deleted" && <p role="status">Deleted saved chats for {project}.</p>}
    {confirm && <Dialog title={`Delete saved chats for ${project}?`} size="small" destructive onClose={close}
      footer={<><Button disabled={busy} onClick={close}>Cancel</Button>
        <Button variant="danger-confirm" busy={busy} busyLabel="Deleting…" onClick={() => void remove()}>Delete</Button></>}>
      <p>This permanently deletes Trantor’s saved copies for {project} on this Mac. The original chats in the agents’ apps stay where they are.</p>
      {state === "error" && <p role="alert">Could not delete saved chats on this Mac. Try again.</p>}
    </Dialog>}
  </>;
}
