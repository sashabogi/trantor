import { CaptureApproval } from "../CaptureApproval";
import { useState } from "react";
import { knownProjects, type Card, type HubClient } from "../../../shared/api/client";
import { intakeFiled } from "../../shell/capture";
import { Input } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { Button } from "../../ui/Button";
import type { CaptureItem } from "./model";

type Props = {
  item: CaptureItem; client: HubClient; cards: Card[];
  onApproved?: () => void; onLeave: () => void; onOpen: () => void; onFiled: (errors: string[]) => Promise<void>;
};

export function CaptureDetail({ item, client, cards, onLeave, onOpen, onFiled, onApproved }: Props) {
  const [mode, setMode] = useState<"start" | "file" | null>(null);
  const [project, setProject] = useState("");
  const [projects, setProjects] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choose = (next: "start" | "file") => {
    setMode(next);
    setProject("");
    setError("");
    if (next === "file") {
      void knownProjects().then(names => setProjects([...new Set([...names, ...cards.map(card => card.project)])].sort()))
        .catch(reason => setError(String(reason)));
    }
  };
  const file = async () => {
    if (busy || !mode || !project.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await client.fileIntake(mode === "start", project.trim(), item.pending.map(row => row.intake_id));
      intakeFiled(client, result);
      await onFiled(result.errors);
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  return <section aria-label="Trantor Tickets" className="flex min-w-0 flex-1 flex-col gap-4 overflow-auto p-5">
    <h2 className="m-0 text-v2-title font-semibold">{item.title}</h2>
    <ul className="list-disc pl-5 text-v2-base">
      {item.pending.map(ticket => <li key={ticket.intake_id}>{ticket.title}</li>)}
      {item.waiting.map(card => <li key={card.id}>#{card.id} {card.title}</li>)}
    </ul>
    {item.pending.length > 0 ? <>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => choose("start")}>Start new project</Button>
        <Button disabled={busy} onClick={() => choose("file")}>File into…</Button>
        <Button disabled={busy} onClick={onLeave}>Leave</Button>
      </div>
      {mode && <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); void file(); }}>
        {mode === "start"
          ? <Input label="Project name" description="The assistant will ask before running commands." value={project} disabled={busy}
              onChange={event => setProject(event.target.value)} />
          : <Select aria-label="Existing project" value={project} disabled={busy} onChange={event => setProject(event.target.value)}>
              <option value="">Choose project</option>
              {projects.map(name => <option key={name}>{name}</option>)}
            </Select>}
        <Button type="submit" variant="primary" busy={busy} disabled={!project.trim()}>{mode === "start" ? "Start" : "File"}</Button>
      </form>}
    </> : <div className="flex gap-2">
      <CaptureApproval client={client} cards={item.waiting} onApproved={onApproved} />
      <Button onClick={onOpen}>Open</Button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
