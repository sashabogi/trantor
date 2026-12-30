import type { LiveEntry, LiveVersion } from "./model";

export const plays = (entry?: LiveEntry) => entry?.type === "film" || entry?.type === "sound";
const formName = (entry: LiveEntry) => entry.format === "tall" ? "Tall, for iPhone" : entry.format === "wide" ? "Wide, for iPad" : entry.title;
/** The file of a version in the form that was last chosen; wide first, since the Mac is wide. */
export const inForm = (version: LiveVersion | undefined, form: string) => version?.entries.find(e => (e.format ?? e.id) === form) ?? version?.entries.find(e => e.format === "wide") ?? version?.entries[version.entries.length - 1];
export function FormSwitch({ entries, shown, choose }: { entries: LiveEntry[]; shown?: LiveEntry; choose: (form: string) => void }) {
  if (entries.length < 2) return null;
  return <div className="live-segment" role="group" aria-label="Form">{[...entries].sort((a, b) => Number(b.format === "tall") - Number(a.format === "tall")).map(entry => <button key={entry.id} aria-pressed={entry.id === shown?.id} onClick={() => choose(entry.format ?? entry.id)}>{formName(entry)}</button>)}</div>;
}
