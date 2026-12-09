// The v2 → Monaco adapter (#14620): the editor reads the Ultraviolet custom properties
// (v2/theme.css) off document.documentElement at runtime and defines its theme and font
// from them, so a palette or mono-font change re-colors every editor. v2 has no
// line-height token: the composer field's 1.65 is the closest v2 value, so it scales.
import type * as monacoTypes from "monaco-editor";

export const V2_MONACO_THEME = "trantor-v2";
const LINE_HEIGHT_RATIO = 1.65; // .v2-composer-field in v2/theme.css, the only v2 line-height

/** Token key → [CSS custom property, fallback mirroring v2/theme.css]. */
export const V2_TOKENS = {
  bg: ["--v2-bg", "#0B0C11"],
  text: ["--v2-text", "#E6E7ED"],
  text2: ["--v2-text-2", "#C9CAD1"],
  muted: ["--v2-muted", "#A9AAB3"],
  faint: ["--v2-faint", "#90929A"],
  accent: ["--v2-accent", "#9BA1FF"],
  accentSoft: ["--v2-accent-soft", "rgba(155, 161, 255, 0.16)"],
  ok: ["--v2-ok", "#7CC49A"],
  warn: ["--v2-warn", "#F2B544"],
  bad: ["--v2-bad", "#E58A8A"],
  panel: ["--v2-panel", "#14151C"],
  edge: ["--v2-edge", "#22252B"],
  edge2: ["--v2-edge-2", "#2A2E36"],
  track: ["--v2-track", "#3A3F47"],
  rowHover: ["--v2-row-hover", "rgba(230, 231, 237, 0.06)"],
  diffAdd: ["--v2-diff-add", "rgba(124, 196, 154, 0.10)"],
  diffDel: ["--v2-diff-del", "rgba(229, 138, 138, 0.10)"],
  mono: ["--v2-mono", '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace'],
  bodySize: ["--text-v2-body", "12px"],
} as const;

export type TokenKey = keyof typeof V2_TOKENS;
export type TokenReader = (name: string) => string;

/** The resolved token values, one field per key. */
export interface V2TokenValues {
  bg: string;
  text: string;
  text2: string;
  muted: string;
  faint: string;
  accent: string;
  accentSoft: string;
  ok: string;
  warn: string;
  bad: string;
  panel: string;
  edge: string;
  edge2: string;
  track: string;
  rowHover: string;
  diffAdd: string;
  diffDel: string;
  mono: string;
  bodySize: string;
}

/** The slice of Monaco the adapter needs, so tests stub it without the editor runtime. */
export interface MonacoThemeHost {
  editor: {
    defineTheme(themeName: string, themeData: monacoTypes.editor.IStandaloneThemeData): void;
    setTheme(themeName: string): void;
  };
}

export interface V2MonacoFont {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

export interface V2MonacoBuild {
  theme: monacoTypes.editor.IStandaloneThemeData;
  font: V2MonacoFont;
}

/** Read the tokens, falling back to the mirrored v2 values when a property is unset. */
export function resolveV2Tokens(read: TokenReader): V2TokenValues {
  const pick = (key: TokenKey) => read(V2_TOKENS[key][0]) || V2_TOKENS[key][1];
  return {
    bg: pick("bg"),
    text: pick("text"),
    text2: pick("text2"),
    muted: pick("muted"),
    faint: pick("faint"),
    accent: pick("accent"),
    accentSoft: pick("accentSoft"),
    ok: pick("ok"),
    warn: pick("warn"),
    bad: pick("bad"),
    panel: pick("panel"),
    edge: pick("edge"),
    edge2: pick("edge2"),
    track: pick("track"),
    rowHover: pick("rowHover"),
    diffAdd: pick("diffAdd"),
    diffDel: pick("diffDel"),
    mono: pick("mono"),
    bodySize: pick("bodySize"),
  };
}

/** Read from the live document: getComputedStyle on the root, per the v2 token contract. */
export function documentTokenReader(): TokenReader {
  return name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/**
 * Monaco parses every theme color with Color.fromHex — parseHex(v) || Color.red — a hex-only
 * grammar, so an rgba() tint paints SOLID RED, not a failure (#14640). Hex out, else null.
 */
export function toMonacoColor(value: string): string | null {
  const v = value.trim();
  const hex = v.match(/^#([0-9a-f]+)$/i)?.[1];
  if (hex && (hex.length === 3 || hex.length === 4 || hex.length === 6 || hex.length === 8)) {
    const digits = hex.length <= 4 ? [...hex].map(c => c + c).join("") : hex;
    return `#${digits.toUpperCase()}`;
  }
  const rgb = v.match(/^rgba?\(\s*([+-]?\d+)\s*,\s*([+-]?\d+)\s*,\s*([+-]?\d+)(?:\s*,\s*([+-]?\d*\.?\d+))?\s*\)$/i);
  if (rgb) {
    const channel = (raw: string) => Math.min(255, Math.max(0, Math.round(Number(raw))));
    const base = [rgb[1], rgb[2], rgb[3]].map(c => channel(c).toString(16).padStart(2, "0")).join("").toUpperCase();
    const alpha = rgb[4] === undefined ? 1 : Math.min(1, Math.max(0, Number(rgb[4])));
    return alpha >= 1 ? `#${base}` : `#${base}${Math.round(alpha * 255).toString(16).padStart(2, "0").toUpperCase()}`;
  }
  if (/^transparent$/i.test(v)) return "#00000000";
  return null;
}

function isLight(color: string): boolean {
  const hex = color.match(/^#([0-9a-f]{6})$/i);
  if (!hex) return false;
  const n = parseInt(hex[1], 16);
  return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 0xff) + 0.114 * (n & 0xff)) / 255 > 0.5;
}

function fontSize(px: string): number {
  const parsed = parseInt(px, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 12;
}

/**
 * Monaco-safe theme colors: the token values converted to the hex Monaco parses, with keys whose
 * values it cannot read DROPPED so the base theme shows through — never fromHex's red fallback.
 */
function monacoColors(tokens: V2TokenValues) {
  const wanted = {
    "editor.background": tokens.bg,
    "editor.foreground": tokens.text,
    "editorGutter.background": tokens.bg,
    "editorLineNumber.foreground": tokens.faint,
    "editorLineNumber.activeForeground": tokens.muted,
    "editor.lineHighlightBackground": tokens.rowHover,
    "editor.selectionBackground": tokens.accentSoft,
    "editorCursor.foreground": tokens.accent,
    "editorIndentGuide.background1": tokens.edge,
    "editorIndentGuide.activeBackground1": tokens.track,
    "editor.findMatchBackground": tokens.accentSoft,
    "editor.findMatchBorder": tokens.accent,
    "editor.findMatchHighlightBackground": tokens.rowHover,
    "editorWidget.background": tokens.panel,
    "editorWidget.border": tokens.edge,
    "editorBracketMatch.background": tokens.accentSoft,
    "editorBracketMatch.border": tokens.accent,
    "diffEditor.insertedTextBackground": tokens.diffAdd,
    "diffEditor.removedTextBackground": tokens.diffDel,
    "diffEditor.insertedLineBackground": tokens.diffAdd,
    "diffEditor.removedLineBackground": tokens.diffDel,
    "scrollbarSlider.background": tokens.edge,
    "scrollbarSlider.hoverBackground": tokens.edge2,
    "scrollbarSlider.activeBackground": tokens.track,
  };
  const out: Record<string, string> = {};
  for (const [id, value] of Object.entries(wanted)) {
    const hex = toMonacoColor(value);
    if (hex !== null) out[id] = hex;
  }
  return out;
}

/** A rule foreground Monaco can parse, or undefined so the rule inherits the theme default. */
function ruleForeground(value: string): string | undefined {
  return toMonacoColor(value) ?? undefined;
}

/** The Monaco theme data + editor font built from resolved v2 tokens. */
export function buildV2MonacoTheme(tokens: V2TokenValues): V2MonacoBuild {
  const font: V2MonacoFont = {
    fontFamily: tokens.mono,
    fontSize: fontSize(tokens.bodySize),
    lineHeight: Math.round(fontSize(tokens.bodySize) * LINE_HEIGHT_RATIO),
  };
  const theme: monacoTypes.editor.IStandaloneThemeData = {
    base: isLight(tokens.bg) ? "vs" : "vs-dark",
    inherit: true,
    rules: [
      { token: "", foreground: ruleForeground(tokens.text) },
      { token: "comment", foreground: ruleForeground(tokens.muted), fontStyle: "italic" },
      { token: "string", foreground: ruleForeground(tokens.warn) },
      { token: "string.escape", foreground: ruleForeground(tokens.text2) },
      { token: "keyword", foreground: ruleForeground(tokens.accent) },
      { token: "keyword.json", foreground: ruleForeground(tokens.accent) },
      { token: "number", foreground: ruleForeground(tokens.ok) },
      { token: "type", foreground: ruleForeground(tokens.ok) },
      { token: "type.identifier", foreground: ruleForeground(tokens.ok) },
      { token: "delimiter", foreground: ruleForeground(tokens.muted) },
      { token: "tag", foreground: ruleForeground(tokens.accent) },
      { token: "attribute.name", foreground: ruleForeground(tokens.warn) },
      { token: "attribute.value", foreground: ruleForeground(tokens.ok) },
      { token: "regexp", foreground: ruleForeground(tokens.bad) },
      { token: "markup.inserted", foreground: ruleForeground(tokens.ok) },
      { token: "markup.deleted", foreground: ruleForeground(tokens.bad) },
      { token: "meta.diff.header", foreground: ruleForeground(tokens.accent), fontStyle: "bold" },
      { token: "meta.diff.file", foreground: ruleForeground(tokens.warn) },
    ],
    colors: monacoColors(tokens),
  };
  return { theme, font };
}

/** (Re)define the theme from the live tokens and make every editor wear it. */
export function applyV2MonacoTheme(monaco: MonacoThemeHost, read: TokenReader = documentTokenReader()): V2MonacoBuild {
  const built = buildV2MonacoTheme(resolveV2Tokens(read));
  monaco.editor.defineTheme(V2_MONACO_THEME, built.theme);
  monaco.editor.setTheme(V2_MONACO_THEME);
  return built;
}

/** Font options for editor creation, from the live v2 mono tokens. */
export function v2MonacoFontOptions(read: TokenReader = documentTokenReader()): V2MonacoFont {
  return buildV2MonacoTheme(resolveV2Tokens(read)).font;
}

/**
 * Keep the theme in step with the app theme: a class/data-theme/style change on the root or a
 * prefers-color-scheme flip re-resolves the tokens and re-applies. Returns a stop function.
 */
export function syncV2MonacoTheme(monaco: MonacoThemeHost): () => void {
  const reapply = () => { applyV2MonacoTheme(monaco); };
  reapply();
  const observer = new MutationObserver(reapply);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  media?.addEventListener("change", reapply);
  return () => {
    observer.disconnect();
    media?.removeEventListener("change", reapply);
  };
}
