import { useState, type FormEvent } from "react";
import { useSavedPrompts, writeSavedPrompts, type SavedPrompt } from "../../../features/chat/savedPrompts";
import { Button } from "../../ui/Button";
import { Input, Textarea } from "../../ui/Input";
import { Section } from "../../ui/Section";

const blank = { id: "", name: "", text: "" };

export function SavedPromptsPage() {
  const prompts = useSavedPrompts();
  const [draft, setDraft] = useState<SavedPrompt>(blank);
  const [editing, setEditing] = useState(false);
  const [feedback, setFeedback] = useState("");
  const name = draft.name.trim();
  const text = draft.text.trim();
  const duplicate = prompts.some(prompt => prompt.id !== draft.id && prompt.name.toLowerCase() === name.toLowerCase());
  const invalid = !name || !text || duplicate;

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (invalid) return;
    const prompt = { id: draft.id || crypto.randomUUID(), name, text };
    const next = prompts.some(item => item.id === prompt.id)
      ? prompts.map(item => item.id === prompt.id ? prompt : item)
      : [...prompts, prompt];
    const persisted = writeSavedPrompts(next);
    setDraft(blank);
    setEditing(false);
    setFeedback(persisted ? `Saved “${name}”.` : `Saved “${name}” for this window only; app settings storage is unavailable.`);
  };

  return (
    <Section title="Saved prompts" sub="Named prompts you can run from the composer or the Cmd-J palette." actions={!editing && <Button onClick={() => { setDraft(blank); setEditing(true); setFeedback(""); }}>Add prompt</Button>}>
      <div className="flex flex-col gap-4">
        {editing && (
          <form className="flex flex-col gap-3" onSubmit={save}>
            <Input label="Prompt name" value={draft.name} autoFocus onChange={event => setDraft(current => ({ ...current, name: event.target.value }))}
              error={duplicate ? "Choose a name that is not already used." : undefined} />
            <Textarea label="Prompt text" description="Running the prompt sends this text to the active project's orchestrator." rows={5} value={draft.text}
              onChange={event => setDraft(current => ({ ...current, text: event.target.value }))} />
            <div className="flex gap-2">
              <Button type="submit" variant="primary" disabledReason={invalid ? "Enter a unique name and prompt text" : null}>Save prompt</Button>
              <Button onClick={() => { setDraft(blank); setEditing(false); }}>Cancel</Button>
            </div>
          </form>
        )}
        {prompts.map(prompt => (
          <div key={prompt.id} data-saved-prompt={prompt.id} className="rounded-lg border border-[var(--v2-edge)] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="m-0 min-w-0 flex-1 text-v2-base font-medium">{prompt.name}</h3>
              <Button onClick={() => { setDraft(prompt); setEditing(true); setFeedback(""); }}>Edit</Button>
              <Button variant="danger" onClick={() => {
                const persisted = writeSavedPrompts(prompts.filter(item => item.id !== prompt.id));
                if (draft.id === prompt.id) { setDraft(blank); setEditing(false); }
                setFeedback(persisted ? `Deleted “${prompt.name}”.` : `Deleted “${prompt.name}” for this window only; app settings storage is unavailable.`);
              }}>Delete</Button>
            </div>
            <p className="mb-0 mt-2 whitespace-pre-wrap text-v2-body text-[var(--v2-muted)]">{prompt.text}</p>
          </div>
        ))}
        {!prompts.length && !editing && <p className="m-0 text-v2-body text-[var(--v2-muted)]">No saved prompts yet.</p>}
        {feedback && <p role="status">{feedback}</p>}
      </div>
    </Section>
  );
}
