import { seatUsageProvider } from "../../../../lib/seat-usage-provider.mjs";
import { isHostIdentity, VENDOR_COLOR } from "../../v2/ui/identity";
import claudeSvg from "@lobehub/icons-static-svg/icons/claude.svg?raw";
import deepseekSvg from "@lobehub/icons-static-svg/icons/deepseek.svg?raw";
import kimiSvg from "@lobehub/icons-static-svg/icons/kimi.svg?raw";
import moonshotSvg from "@lobehub/icons-static-svg/icons/moonshot.svg?raw";
import geminiSvg from "@lobehub/icons-static-svg/icons/gemini.svg?raw";
import openrouterSvg from "@lobehub/icons-static-svg/icons/openrouter.svg?raw";
import ollamaSvg from "@lobehub/icons-static-svg/icons/ollama.svg?raw";
// Codex brand mark (#13062): OpenAI ships it only as raster app icons, so this is lobehub codex-color (MIT), white tile dropped; Codex is an OpenAI trademark.
import codexSvg from "../../shared/codex.svg?raw";
import opencodeSvg from "@lobehub/icons-static-svg/icons/opencode.svg?raw";
import openaiSvg from "@lobehub/icons-static-svg/icons/openai.svg?raw";
import zaiSvg from "@lobehub/icons-static-svg/icons/zai.svg?raw";
import qwenSvg from "@lobehub/icons-static-svg/icons/qwen.svg?raw";
import { dictGet } from "../../shared/dict";

export type Brand = { svg: string; hex: string; label: string };

function markSvg(svg: string): string {
  return svg.replace(/<title>.*?<\/title>/g, "");
}

export const BRANDS = {
  claude:     { svg: markSvg(claudeSvg), hex: VENDOR_COLOR["Claude"], label: "Claude" },
  anthropic:  { svg: markSvg(claudeSvg), hex: VENDOR_COLOR["Claude"], label: "Claude" },
  codex:      { svg: markSvg(codexSvg), hex: VENDOR_COLOR["Codex"], label: "Codex" },
  opencode:   { svg: markSvg(opencodeSvg), hex: "#e8e8ee", label: "OpenCode" },
  openai:     { svg: markSvg(openaiSvg), hex: "#e8e8ee", label: "OpenAI" },
  deepseek:   { svg: markSvg(deepseekSvg), hex: VENDOR_COLOR["DeepSeek"], label: "DeepSeek" },
  kimi:       { svg: markSvg(kimiSvg), hex: VENDOR_COLOR["Kimi"], label: "Kimi" },
  moonshot:   { svg: markSvg(moonshotSvg), hex: VENDOR_COLOR["Moonshot"], label: "Moonshot" },
  glm:        { svg: markSvg(zaiSvg), hex: VENDOR_COLOR["GLM (Z.ai)"], label: "GLM (Z.ai)" },
  zai:        { svg: markSvg(zaiSvg), hex: VENDOR_COLOR["Z.ai"], label: "Z.ai" },
  agy:        { svg: markSvg(geminiSvg), hex: VENDOR_COLOR.Gemini, label: "Gemini" },
  gemini:     { svg: markSvg(geminiSvg), hex: "#8E75B2", label: "Gemini" },
  openrouter: { svg: markSvg(openrouterSvg), hex: "#94A3B8", label: "OpenRouter" },
  ollama:     { svg: markSvg(ollamaSvg), hex: "#c8c8d0", label: "Ollama" },
  qwen:       { svg: markSvg(qwenSvg), hex: VENDOR_COLOR["Qwen"], label: "Qwen" },
} as const satisfies Record<string, Brand>;



/** The brand for a session/name: "deepseek:example-project-j" → deepseek; "MacBook-Example:x" → claude.
 *  #11604: multi-instance seats register the -N-suffixed agent id as their llm ("codex-2",
 *  heartbeat RELAY_AGENT verbatim) — the suffix is an instance number, not a brand, so it is
 *  stripped before the brand table lookup; an unknown base still monograms. */
export function brandFor(name: string, llm?: string, machineId?: string): Brand | null {
  const key = seatUsageProvider({ session: name, llm });
  const brand = dictGet(BRANDS, key);
  if (brand) return brand;
  if (isHostIdentity(name, machineId)) return BRANDS.claude;
  return null;
}

export const BRAND_SVGS: Record<string, string> = Object.fromEntries(Object.entries(BRANDS).map(([key, brand]) => [key, brand.svg]));
export const BRAND_PATHS: Record<string, string> = Object.fromEntries(Object.entries(BRAND_SVGS).map(([key, svg]) => [key, /<path[^>]* d="([^"]+)"/.exec(svg)?.[1] ?? ""]));
