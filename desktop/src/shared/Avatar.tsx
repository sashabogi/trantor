// Brand avatars use real marks, not letters, from SVGs bundled at build time (CSP forbids
// remote assets); each SVG is viewBox 24 with currentColor fill so brand
// color is CSS `color`. Resolution order: explicit `llm` prop, then the name's brand token,
// then host-looking names resolve to Claude, else a deterministic monogram.
import { isHostIdentity, VENDOR_COLOR } from "../v2/ui/identity";
import { useOwnMachineId } from "../v2/ui/useMachineId";
import claudeSvg from "@lobehub/icons-static-svg/icons/claude.svg?raw";
import deepseekSvg from "@lobehub/icons-static-svg/icons/deepseek.svg?raw";
import kimiSvg from "@lobehub/icons-static-svg/icons/kimi.svg?raw";
import moonshotSvg from "@lobehub/icons-static-svg/icons/moonshot.svg?raw";
import geminiSvg from "@lobehub/icons-static-svg/icons/gemini.svg?raw";
import openrouterSvg from "@lobehub/icons-static-svg/icons/openrouter.svg?raw";
import ollamaSvg from "@lobehub/icons-static-svg/icons/ollama.svg?raw";
// Codex brand mark (#13062): OpenAI ships it only as raster app icons, so this is lobehub codex-color (MIT), white tile dropped; Codex is an OpenAI trademark.
import codexSvg from "./codex.svg?raw";
import opencodeSvg from "@lobehub/icons-static-svg/icons/opencode.svg?raw";
import openaiSvg from "@lobehub/icons-static-svg/icons/openai.svg?raw";
import zaiSvg from "@lobehub/icons-static-svg/icons/zai.svg?raw";
import qwenSvg from "@lobehub/icons-static-svg/icons/qwen.svg?raw";
import { dictGet } from "./dict";

type Brand = { svg: string; hex: string; label: string };

const BRANDS = {
  claude:     { svg: claudeSvg, hex: VENDOR_COLOR["Claude"], label: "Claude" },
  anthropic:  { svg: claudeSvg, hex: VENDOR_COLOR["Claude"], label: "Claude" },
  codex:      { svg: codexSvg, hex: VENDOR_COLOR["Codex"], label: "Codex" },
  opencode:   { svg: opencodeSvg, hex: "#e8e8ee", label: "OpenCode" },
  openai:     { svg: openaiSvg, hex: "#e8e8ee", label: "OpenAI" },
  deepseek:   { svg: deepseekSvg, hex: VENDOR_COLOR["DeepSeek"], label: "DeepSeek" },
  kimi:       { svg: kimiSvg, hex: VENDOR_COLOR["Kimi"], label: "Kimi" },
  moonshot:   { svg: moonshotSvg, hex: VENDOR_COLOR["Moonshot"], label: "Moonshot" },
  glm:        { svg: zaiSvg, hex: VENDOR_COLOR["GLM (Z.ai)"], label: "GLM (Z.ai)" },
  zai:        { svg: zaiSvg, hex: VENDOR_COLOR["Z.ai"], label: "Z.ai" },
  gemini:     { svg: geminiSvg, hex: "#8E75B2", label: "Gemini" },
  openrouter: { svg: openrouterSvg, hex: "#94A3B8", label: "OpenRouter" },
  ollama:     { svg: ollamaSvg, hex: "#c8c8d0", label: "Ollama" },
  qwen:       { svg: qwenSvg, hex: VENDOR_COLOR["Qwen"], label: "Qwen" },
} as const satisfies Record<string, Brand>;



/** The brand for a session/name: "deepseek:example-project-j" → deepseek; "MacBook-Example:x" → claude.
 *  #11604: multi-instance seats register the -N-suffixed agent id as their llm ("codex-2",
 *  heartbeat RELAY_AGENT verbatim) — the suffix is an instance number, not a brand, so it is
 *  stripped before the brand table lookup; an unknown base still monograms. */
export function brandFor(name: string, llm?: string, machineId?: string): Brand | null {
  const key = (llm || name.split(":")[0] || "").toLowerCase().trim();
  const brand = dictGet(BRANDS, key) ?? dictGet(BRANDS, key.replace(/-\d+$/, ""));
  if (brand) return brand;
  if (isHostIdentity(name, machineId)) return BRANDS.claude;
  return null;
}

export function hueOf(name: string) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

export function Avatar({ name, llm, size = 52 }: { name: string; llm?: string; size?: number }) {
  const machineId = useOwnMachineId();
  const brand = brandFor(name, llm, machineId);
  if (brand) {
    return (
      <span className="flex shrink-0 items-center justify-center rounded-full"
            title={brand.label}
            style={{ width: size, height: size, background: `${brand.hex}22` }}>
        <span aria-label={brand.label}
              style={{ color: brand.hex, fontSize: size * 0.55, lineHeight: 0 }}
              dangerouslySetInnerHTML={{ __html: brand.svg }} />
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
    <span aria-label={brand.label} title={brand.label}
          style={{ color: brand.hex, fontSize: size, lineHeight: 0, display: "inline-flex" }}
          dangerouslySetInnerHTML={{ __html: brand.svg }} />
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
  let t = s.replace(/<[^>]{1,120}>/g, " ");            // XML-ish frames
  t = t.replace(/\[Image #\d+\]/g, " ");
  t = t.replace(/^\s*(subagent|general-purpose|Explore|explore|Task|Plan):\s*/i, "");
  t = t.replace(/^\s*(you are|you're)\s+/i, "");
  t = t.replace(/\s+/g, " ").trim();
  return t || "untitled";
}
