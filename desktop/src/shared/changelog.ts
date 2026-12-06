// #14809: release notes for the "What's new" sheet. The app bundles the repo's CHANGELOG.md at build
// time (vite define __TRANTOR_CHANGELOG__); the update banner reads the next release's GitHub body.
// Both are the same markdown shape: "## Trantor 2.1.62 (date)" headings over "- " bullet lines.

export type NotesBlock =
  | { kind: "heading"; text: string }
  | { kind: "item"; text: string }
  | { kind: "para"; text: string };

export type AppSection = { version: string; title: string; body: string };

/** The CHANGELOG.md text baked in at build time (vitest.config.ts defines it as ""). */
export function bundledChangelog(): string {
  return __TRANTOR_CHANGELOG__;
}

function parts(v: string): number[] {
  return v.replace(/^v/, "").split(".").slice(0, 3).map(n => Number.parseInt(n, 10) || 0);
}

function compare(a: string, b: string): number {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** Every changelog section that names a desktop app version ("Trantor X.Y.Z"), newest first. */
export function appSections(md: string): AppSection[] {
  const out: AppSection[] = [];
  let cur: AppSection | null = null;
  let lines: string[] = [];
  const close = () => { if (cur) out.push({ ...cur, body: lines.join("\n").trim() }); };
  for (const line of md.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      close();
      const m = /\bTrantor (\d+\.\d+\.\d+)/.exec(line);
      cur = m?.[1] ? { version: m[1], title: line.slice(3).trim(), body: "" } : null;
      lines = [];
    } else if (cur) {
      lines.push(line);
    }
  }
  close();
  return out.sort((a, b) => compare(b.version, a.version));
}

/** The sections a user moving from `from` to `to` hasn't seen: (from, to], or just `to` when from is unknown. */
export function sectionsSince(md: string, from: string | null, to: string): AppSection[] {
  return appSections(md).filter(s => compare(s.version, to) <= 0 && (from ? compare(s.version, from) > 0 : compare(s.version, to) === 0));
}

/** Markdown notes as display blocks: "##" headings, "- " or "* " bullets, everything else as paragraphs. */
export function notesBlocks(md: string): NotesBlock[] {
  const out: NotesBlock[] = [];
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("<!--")) continue;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = /^[-*]\s+(.*)$/.exec(line);
    if (heading?.[1]) out.push({ kind: "heading", text: heading[1] });
    else if (item?.[1]) out.push({ kind: "item", text: item[1] });
    else out.push({ kind: "para", text: line });
  }
  return out;
}

const SEEN_KEY = "tr.whatsNew.seen";

/** The app version whose notes the user last closed, or null before the first time. */
export function seenVersion(): string | null {
  try { return localStorage.getItem(SEEN_KEY); } catch { return null; }
}

export function markSeen(version: string): void {
  try { localStorage.setItem(SEEN_KEY, version); } catch { /* storage blocked: the sheet just shows again next launch */ }
}
