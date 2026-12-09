// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as monacoTypes from "monaco-editor";
import {
  V2_MONACO_THEME, V2_TOKENS, applyV2MonacoTheme, buildV2MonacoTheme,
  documentTokenReader, resolveV2Tokens, syncV2MonacoTheme, toMonacoColor, v2MonacoFontOptions,
  type MonacoThemeHost,
} from "./monacoTheme";

// vitest runs the desktop package's tests from desktop/, as turbo does; focusStyles.test.ts
// reads theme.css the same package-relative way.
const themeCss = readFileSync("src/v2/theme.css", "utf8");
const stylesCss = readFileSync("src/styles.css", "utf8");

const STUB = {
  "--v2-bg": "#0A0B0D",
  "--v2-text": "#EDEEF0",
  "--v2-text-2": "#C6CAD0",
  "--v2-muted": "#A0A6AE",
  "--v2-faint": "#70767F",
  "--v2-accent": "#90B0FF",
  "--v2-accent-soft": "rgba(144, 176, 255, 0.20)",
  "--v2-ok": "#80C8A0",
  "--v2-warn": "#F4BA50",
  "--v2-bad": "#E89090",
  "--v2-panel": "#131418",
  "--v2-edge": "#23262C",
  "--v2-edge-2": "#2B2F37",
  "--v2-track": "#3C4149",
  "--v2-row-hover": "rgba(240, 242, 244, 0.07)",
  "--v2-diff-add": "rgba(128, 200, 160, 0.11)",
  "--v2-diff-del": "rgba(232, 144, 144, 0.11)",
  "--v2-mono": '"Stub Mono", "SF Mono", monospace',
  "--text-v2-body": "13px",
} satisfies Record<string, string>;

beforeEach(() => {
  for (const [name, value] of Object.entries(STUB)) document.documentElement.style.setProperty(name, value);
});
afterEach(() => {
  for (const name of Object.keys(STUB)) document.documentElement.style.removeProperty(name);
});

function stubbedTheme() {
  return buildV2MonacoTheme(resolveV2Tokens(documentTokenReader()));
}

describe("the v2 → Monaco theme adapter", () => {
  it("maps the editor surface colors onto the v2 tokens", () => {
    const { theme } = stubbedTheme();
    expect(theme.colors["editor.background"]).toBe(STUB["--v2-bg"]);
    expect(theme.colors["editor.foreground"]).toBe(STUB["--v2-text"]);
    expect(theme.colors["editorGutter.background"]).toBe(STUB["--v2-bg"]);
    expect(theme.colors["editorLineNumber.foreground"]).toBe(STUB["--v2-faint"]);
    expect(theme.colors["editorLineNumber.activeForeground"]).toBe(STUB["--v2-muted"]);
    expect(theme.colors["editor.lineHighlightBackground"]).toBe("#F0F2F412");
    expect(theme.colors["editor.selectionBackground"]).toBe("#90B0FF33");
    expect(theme.colors["editorCursor.foreground"]).toBe(STUB["--v2-accent"]);
    expect(theme.colors["editorIndentGuide.background1"]).toBe(STUB["--v2-edge"]);
    expect(theme.colors["editorIndentGuide.activeBackground1"]).toBe(STUB["--v2-track"]);
    expect(theme.colors["editor.findMatchBackground"]).toBe("#90B0FF33");
    expect(theme.colors["editor.findMatchBorder"]).toBe(STUB["--v2-accent"]);
    expect(theme.colors["editor.findMatchHighlightBackground"]).toBe("#F0F2F412");
    expect(theme.base).toBe("vs-dark");
    expect(theme.inherit).toBe(true);
  });

  it("feeds Monaco only hex it can parse: the rgba tints keep their alpha, never its red fallback", () => {
    // #14640: Monaco's standalone theme service runs every color through Color.fromHex —
    // parseHex(v) || Color.red — so a raw rgba() line highlight painted the cursor line a solid
    // full-width red band. Converted #RRGGBBAA survives with the tint; nothing can become red.
    expect(toMonacoColor("rgba(231, 233, 236, 0.06)")).toBe("#E7E9EC0F");
    expect(toMonacoColor("rgb(138, 168, 255)")).toBe("#8AA8FF");
    expect(toMonacoColor("#e7e9ec")).toBe("#E7E9EC");
    expect(toMonacoColor("#E7E9")).toBe("#EE77EE99");
    expect(toMonacoColor("transparent")).toBe("#00000000");
    expect(toMonacoColor("var(--v2-row-hover)")).toBeNull();
    const { theme } = stubbedTheme();
    expect(theme.colors["editor.lineHighlightBackground"]).toBe("#F0F2F412");
    expect(theme.colors["editorBracketMatch.background"]).toBe("#90B0FF33");
    expect(theme.colors["diffEditor.insertedTextBackground"]).toBe("#80C8A01C");
    expect(theme.colors["diffEditor.removedLineBackground"]).toBe("#E890901C");
    for (const [id, value] of Object.entries(theme.colors)) {
      expect(value, `${id} matches Monaco's hex grammar`).toMatch(/^#[0-9A-F]{6}([0-9A-F]{2})?$/);
    }
    for (const rule of theme.rules) {
      if (rule.foreground !== undefined) expect(rule.foreground).toMatch(/^#[0-9A-F]{6}([0-9A-F]{2})?$/);
    }
  });

  it("drops a color Monaco cannot parse so the base theme shows through instead of red", () => {
    document.documentElement.style.setProperty("--v2-row-hover", "1.5rem");
    document.documentElement.style.setProperty("--v2-text", "1rem");
    const { theme } = stubbedTheme();
    expect(theme.colors["editor.lineHighlightBackground"]).toBeUndefined();
    expect(theme.colors["editor.findMatchHighlightBackground"]).toBeUndefined();
    expect(theme.colors["editor.foreground"]).toBeUndefined();
    expect(theme.rules[0].foreground).toBeUndefined();
    expect(theme.colors["editor.background"]).toBe(STUB["--v2-bg"]);
    expect(theme.colors["editorCursor.foreground"]).toBe(STUB["--v2-accent"]);
  });

  it("maps syntax token colors onto the v2 semantic tokens", () => {
    const rules = Object.fromEntries(stubbedTheme().theme.rules.map(r => [r.token, r]));
    expect(rules[""].foreground).toBe(STUB["--v2-text"]);
    expect(rules.comment.foreground).toBe(STUB["--v2-muted"]);
    expect(rules.comment.fontStyle).toBe("italic");
    expect(rules.string.foreground).toBe(STUB["--v2-warn"]);
    expect(rules["string.escape"].foreground).toBe(STUB["--v2-text-2"]);
    expect(rules.keyword.foreground).toBe(STUB["--v2-accent"]);
    expect(rules["keyword.json"].foreground).toBe(STUB["--v2-accent"]);
    expect(rules.number.foreground).toBe(STUB["--v2-ok"]);
    expect(rules.type.foreground).toBe(STUB["--v2-ok"]);
    expect(rules["type.identifier"].foreground).toBe(STUB["--v2-ok"]);
    expect(rules.delimiter.foreground).toBe(STUB["--v2-muted"]);
    expect(rules.tag.foreground).toBe(STUB["--v2-accent"]);
    expect(rules["attribute.name"].foreground).toBe(STUB["--v2-warn"]);
    expect(rules["attribute.value"].foreground).toBe(STUB["--v2-ok"]);
    expect(rules.regexp.foreground).toBe(STUB["--v2-bad"]);
    expect(rules["markup.inserted"].foreground).toBe(STUB["--v2-ok"]);
    expect(rules["markup.deleted"].foreground).toBe(STUB["--v2-bad"]);
    expect(rules["meta.diff.header"].foreground).toBe(STUB["--v2-accent"]);
    expect(rules["meta.diff.header"].fontStyle).toBe("bold");
    expect(rules["meta.diff.file"].foreground).toBe(STUB["--v2-warn"]);
  });

  it("takes the editor font from the v2 mono tokens: family, size, scaled line height", () => {
    expect(v2MonacoFontOptions()).toEqual({
      fontFamily: STUB["--v2-mono"],
      fontSize: 13,
      lineHeight: 21, // 13px × 1.65, the composer field's ratio
    });
  });

  it("falls back to the mirrored v2 values when a property is unset", () => {
    for (const name of Object.keys(STUB)) document.documentElement.style.removeProperty(name);
    const tokens = resolveV2Tokens(documentTokenReader());
    expect(tokens.bg).toBe("#0B0C11");
    expect(tokens.mono).toBe('"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace');
    expect(v2MonacoFontOptions()).toEqual({ fontFamily: tokens.mono, fontSize: 12, lineHeight: 20 });
  });

  it("keeps every fallback in step with the token's source stylesheet", () => {
    const keys = ["bg", "text", "text2", "muted", "faint", "accent", "accentSoft", "ok", "warn", "bad",
      "panel", "edge", "edge2", "track", "rowHover", "diffAdd", "diffDel", "mono", "bodySize"] as const;
    for (const key of keys) {
      const [name, fallback] = V2_TOKENS[key];
      const source = name === "--text-v2-body" ? stylesCss : themeCss;
      let declared = source.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim();
      const alias = /^var\((--v2-[a-z0-9-]+)\)$/.exec(declared ?? "");
      if (alias) declared = themeCss.match(new RegExp(`${alias[1]}:\\s*([^;]+);`))?.[1]?.trim();
      expect(declared, `${name} in its stylesheet`).toBe(fallback);
    }
  });

  it("picks the light base when the v2 background reads light", () => {
    document.documentElement.style.setProperty("--v2-bg", "#F4F5F7");
    expect(stubbedTheme().theme.base).toBe("vs");
  });

  it("defines the theme and sets it live, re-defining when a token changes", () => {
    const themes: monacoTypes.editor.IStandaloneThemeData[] = [];
    const setTheme = vi.fn();
    const monaco: MonacoThemeHost = {
      editor: {
        defineTheme: (_themeName: string, data: monacoTypes.editor.IStandaloneThemeData) => { themes.push(data); },
        setTheme,
      },
    };
    applyV2MonacoTheme(monaco);
    expect(setTheme).toHaveBeenCalledWith(V2_MONACO_THEME);
    expect(themes).toHaveLength(1);
    expect(themes[0].colors["editor.background"]).toBe(STUB["--v2-bg"]);
    document.documentElement.style.setProperty("--v2-bg", "#101318");
    applyV2MonacoTheme(monaco);
    expect(themes).toHaveLength(2);
    expect(themes[1].colors["editor.background"]).toBe("#101318");
  });

  it("re-applies when the app theme changes on the root element", async () => {
    const defineTheme = vi.fn();
    const setTheme = vi.fn();
    const monaco: MonacoThemeHost = { editor: { defineTheme, setTheme } };
    const stop = syncV2MonacoTheme(monaco);
    expect(defineTheme).toHaveBeenCalledTimes(1);
    document.documentElement.setAttribute("data-theme", "light");
    await new Promise(r => setTimeout(r, 0));
    expect(defineTheme).toHaveBeenCalledTimes(2);
    stop();
    document.documentElement.setAttribute("data-theme", "dark");
    await new Promise(r => setTimeout(r, 0));
    expect(defineTheme).toHaveBeenCalledTimes(2);
  });
});
