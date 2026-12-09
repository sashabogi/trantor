import { useState, type FormEvent } from "react";
import type { Card, HubClient, Peer } from "../../../shared/api/client";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ErrorState } from "../../ui/ErrorState";
import { Input, Textarea } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { seatLabel } from "../../ui/identity";

const FORM_ID = "v2-new-card-form";

export function NewCardSheet({ client, project, peers, onClose, onCreated }: {
  client: HubClient; project: string; peers: Peer[]; onClose: () => void; onCreated: (card: Card) => void;
}) {
  const [title, setTitle] = useState("");
  const [drill, setDrill] = useState("");
  const [assignee, setAssignee] = useState("");
  const [difficulty, setDifficulty] = useState("medium");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || !drill.trim() || busy) return;
    setBusy(true); setError("");
    try {
      const card = await client.addCard({ project, title: title.trim(), drill: drill.trim(), assignee, difficulty });
      onCreated(card);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const field = "v2-control mt-1 block w-full rounded-lg border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] px-2.5 py-2 text-v2-base text-[var(--v2-text)]";
  return (
    <Dialog title="New card" description={`File work in ${project}. It starts in To do.`} onClose={() => { if (!busy) onClose(); }}
      footer={<>
        <Button data-dialog-cancel onClick={onClose} disabledReason={busy ? "Creating the card" : null}>Cancel</Button>
        <Button type="submit" form={FORM_ID} variant="primary" busy={busy} busyLabel="Creating…"
          disabledReason={!title.trim() ? "A title is required" : !drill.trim() ? "A drill is required" : null}>Create card</Button>
      </>}>
      <form id={FORM_ID} onSubmit={submit} className="flex flex-col gap-3">
        <Input label="Title" required value={title} onChange={e => setTitle(e.target.value)} maxLength={200} />
        <div>
          <Textarea label="Drill" required value={drill} onChange={e => setDrill(e.target.value)} maxLength={300} rows={4}
            placeholder="What someone runs to accept this card" className="resize-y" />
          <span className="mt-1 block text-right text-v2-micro text-[var(--v2-muted)]">{drill.length}/300</span>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-v2-base font-medium">Assignee <span className="font-normal text-[var(--v2-muted)]">(optional)</span>
            <Select value={assignee} onChange={e => setAssignee(e.target.value)} className={field}>
              <option value="">Unassigned</option>
              {peers.map(peer => <option key={peer.session} value={peer.session}>{seatLabel(peer.session)}</option>)}
            </Select>
          </label>
          <label className="text-v2-base font-medium">Difficulty
            <Select value={difficulty} onChange={e => setDifficulty(e.target.value)} className={field}>
              <option value="easy">Easy</option><option value="medium">Medium</option><option value="hard">Hard</option>
            </Select>
          </label>
        </div>
        {error && <ErrorState title="Couldn’t create card" detail={error} />}
      </form>
    </Dialog>
  );
}
