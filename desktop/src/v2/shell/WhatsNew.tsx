// #14809: "What's new" after an update. The notes come from CHANGELOG.md, bundled at build time; the
// sheet opens once when the running version differs from the last one the user closed, and Settings >
// About reopens it. The update banner reuses WhatsNewSheet for the next release's GitHub notes.
import { useEffect, useState, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { bundledChangelog, markSeen, notesBlocks, sectionsSince, seenVersion, type AppSection } from "../../shared/changelog";
import { Button } from "../ui/Button";
import { useEscape } from "../ui/useEscape";

/** Inline `code` spans as <code>, the rest as text. */
function inline(text: string): ReactNode[] {
  return text.split("`").map((part, i) => i % 2 ? <code key={i} className="rounded bg-[var(--v2-raised)] px-1 font-mono">{part}</code> : part);
}

export function NotesBody({ md }: { md: string }) {
  const blocks = notesBlocks(md);
  const out: ReactNode[] = [];
  let items: ReactNode[] = [];
  const flush = () => {
    if (items.length) out.push(<ul key={`ul${out.length}`} className="m-0 mb-3 flex list-disc flex-col gap-1.5 pl-5">{items}</ul>);
    items = [];
  };
  blocks.forEach((b, i) => {
    if (b.kind === "item") { items.push(<li key={i}>{inline(b.text)}</li>); return; }
    flush();
    out.push(b.kind === "heading"
      ? <h3 key={i} className="m-0 mb-2 mt-1 text-v2-base font-semibold text-[var(--v2-text)]">{inline(b.text)}</h3>
      : <p key={i} className="m-0 mb-3">{inline(b.text)}</p>);
  });
  flush();
  return <div className="text-v2-body text-[var(--v2-text)]">{out}</div>;
}

/** The sections as one markdown body: a heading per version only when there is more than one. */
export function sectionsMarkdown(sections: AppSection[]): string {
  if (sections.length === 1) return sections[0]?.body ?? "";
  return sections.map(s => `## Trantor ${s.version}\n${s.body}`).join("\n\n");
}

export function WhatsNewSheet({ title, md, onClose }: { title: string; md: string; onClose: () => void }) {
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => before?.focus();
  }, []);
  useEscape(onClose);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[var(--v2-scrim)] pt-[9vh]" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={title} data-whats-new
        className="flex max-h-[78vh] w-[520px] max-w-[92vw] flex-col rounded-xl border border-[var(--v2-edge-2)] bg-[var(--v2-panel)] p-5 shadow-[var(--v2-shadow-sheet)]">
        <h2 className="m-0 mb-3 text-v2-title font-semibold">{title}</h2>
        <div className="min-h-0 flex-1 overflow-auto">
          {md.trim() ? <NotesBody md={md} /> : <p className="m-0 text-v2-body text-[var(--v2-muted)]">No release notes were published for this version.</p>}
        </div>
        <div className="mt-4 flex justify-end">
          <Button autoFocus variant="primary" onClick={onClose}>Close</Button>
        </div>
      </div>
    </div>
  );
}

/** The notes this install hasn't shown yet, or null when there is nothing new to show. */
export function pendingNotes(md: string, current: string, seen: string | null): { title: string; md: string } | null {
  if (!current || seen === current) return null;
  const sections = sectionsSince(md, seen, current);
  if (!sections.length) return null;
  return { title: `What's new in Trantor ${current}`, md: sectionsMarkdown(sections) };
}

/** Mounted once in the shell: opens the sheet after an update, once per version. */
export function WhatsNewOnUpdate({ changelog = bundledChangelog(), version }: { changelog?: string; version?: () => Promise<string> }) {
  const [notes, setNotes] = useState<{ title: string; md: string; current: string } | null>(null);
  useEffect(() => {
    let live = true;
    (version ?? getVersion)().then(current => {
      if (!live) return;
      const next = pendingNotes(changelog, current, seenVersion());
      // A version with no notes still counts as seen, so its notes never pop up late.
      if (next) setNotes({ ...next, current }); else if (current) markSeen(current);
    }).catch(() => {});
    return () => { live = false; };
  }, [changelog, version]);
  if (!notes) return null;
  return <WhatsNewSheet title={notes.title} md={notes.md} onClose={() => { markSeen(notes.current); setNotes(null); }} />;
}

/** Settings > About: reopen this version's notes whenever you like. */
export function WhatsNewButton({ version, changelog = bundledChangelog() }: { version: string; changelog?: string }) {
  const [open, setOpen] = useState(false);
  const sections = version ? sectionsSince(changelog, null, version) : [];
  return (
    <>
      <Button onClick={() => setOpen(true)} disabledReason={sections.length ? null : "No notes for this version"}>What's new</Button>
      {open && <WhatsNewSheet title={`What's new in Trantor ${version}`} md={sectionsMarkdown(sections)} onClose={() => setOpen(false)} />}
    </>
  );
}
