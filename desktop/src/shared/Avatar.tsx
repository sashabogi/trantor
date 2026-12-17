import { iconSize } from "../v2/ui/Icon";
// Brand avatars use real marks, not letters, from SVGs bundled at build time (CSP forbids
// remote assets); each SVG is viewBox 24 with currentColor fill so brand
// color is CSS `color`. Resolution order: explicit `llm` prop, then the name's brand token,
// then host-looking names resolve to Claude, else a deterministic monogram.
import { isHostIdentity } from "../v2/ui/identity";
import { useOwnMachineId } from "../v2/ui/useMachineId";
import { BrandMark } from "../features/fleet/BrandMark";
import { brandFor } from "../features/fleet/brands";
export { brandFor } from "../features/fleet/brands";

import { hueOf } from "./hue";
export { hueOf } from "./hue";

export function Avatar({ name, llm, size = 52 }: { name: string; llm?: string; size?: number }) {
  const machineId = useOwnMachineId();
  const brand = brandFor(name, llm, machineId);
  if (brand) {
    return (
      <span className="flex shrink-0 items-center justify-center rounded-full"
            title={brand.label} role="img" aria-label={brand.label}
            style={{ width: size, height: size, background: `${brand.hex}22` }}>
        <BrandMark brand={brand} size={iconSize(size * 0.55)} />
      </span>
    );
  }
  const h = hueOf(name);
  return (
    <span className="flex shrink-0 items-center justify-center rounded-full font-semibold"
          style={{
            width: size, height: size, fontSize: size * 0.36,
            background: `hsl(${h} 32% 26%)`, color: `hsl(${h} 55% 72%)`,
          }}>
      {name.slice(0, 2)}
    </span>
  );
}

/** Display name for a sender: the LLM first, the machine second — "claude · laptop". */
export function displayName(session: string, llm?: string, machineId?: string): string {
  const head = session.split(":")[0] ?? session;
  const brand = brandFor(session, llm, machineId);
  if (brand && isHostIdentity(session, machineId)) return `${brand.label.toLowerCase().split(" ")[0]} · ${head}`;
  return head;
}

/** The bare tinted mark, for inline use next to a name — no circle. */
export function BrandGlyph({ name, llm, size = 13 }: { name: string; llm?: string; size?: number }) {
  const machineId = useOwnMachineId();
  const brand = brandFor(name, llm, machineId);
  if (!brand) return null;
  return (
    <span aria-label={brand.label} title={brand.label}><BrandMark brand={brand} size={iconSize(size)} /></span>
  );
}

/** One inline identity everywhere an agent is named: mark + LLM-first name + model when known. */
export function AgentChip({ session, llm, model, size = 12 }: {
  session: string; llm?: string; model?: string; size?: number;
}) {
  const machineId = useOwnMachineId();
  return (
    <span className="tr-chip max-w-full">
      <BrandGlyph name={session} llm={llm} size={size} />
      <span className="truncate">{displayName(session, llm, machineId)}</span>
      {model && <span className="tr-mono truncate opacity-75">{model}</span>}
    </span>
  );
}

/** Machine-generated card titles, made human-readable. The REAL fix is upstream (the focus hook now
 * refuses to card harness-injected prompts; Scrooge-summarized titles are the follow-up) — this
 * cleans what is ALREADY on the board and whatever still slips through. */
export function cleanTitle(raw: string): string {
  const s = String(raw ?? "");
  if (/^\s*<task-notification>/i.test(s)) return "background task update";
  if (/^\s*<teammate-message/i.test(s)) return "teammate message";
  // #16829: a paste wrapper is transport, and a stored title is cut mid-tag ("<pasted_content id=\"f"),
  // so the tag goes whether or not it closes.
  let t = s.replace(/<\/?pasted_content\b[^>]*(?:>|$)/g, " ");
  t = t.replace(/<[^>]{1,120}>/g, " ");                // XML-ish frames
  t = t.replace(/\[Image #\d+\]/g, " ");
  t = t.replace(/^\s*(subagent|general-purpose|Explore|explore|Task|Plan):\s*/i, "");
  t = t.replace(/^\s*(you are|you're)\s+/i, "");
  t = t.replace(/\s+/g, " ").trim();
  return t || "untitled";
}
