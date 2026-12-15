import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "trantor-icon-lint-"));
const source = join(dir, "desktop/src");
mkdirSync(source, { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function lint(code: string) {
  const file = join(source, "Probe.tsx");
  writeFileSync(file, code);
  const result = spawnSync(resolve("../node_modules/.bin/oxlint"), ["--config", resolve("../oxlint.config.ts"), file], { encoding: "utf8" });
  expect(result.error).toBeUndefined();
  return (result.stdout || "") + (result.stderr || "");
}

describe("icon lint regression", () => {
  it.each(["▸", "⠿", "✓", "↵", "⚠️", "📄", "❤️", "☀️", "&#10003;", "&times;"])("rejects %s in JSX", glyph => {
    expect(lint(`export const Control = () => <button>${glyph}</button>;`)).toContain("no-icon-glyphs");
  });
  it("rejects icons hidden in conditional strings", () => {
    expect(lint('export const Control = ({open}) => <button>{open ? "▾" : "▸"}</button>;')).toContain("no-icon-glyphs");
  });
  it("rejects template-string emoji", () => {
    expect(lint('export const Control = ({label}) => <button>{`📄 ${label}`}</button>;')).toContain("no-icon-glyphs");
  });
  it("rejects bypassing the wrapper", () => {
    expect(lint('import { Check as Done } from "lucide-react"; export const Control = () => <Done size={13} />;')).toContain("no-icon-glyphs");
  });
  it("allows keyboard notation and mathematical prose", () => {
    expect(lint('export const Hint = () => <><Kbd>⌘↵</Kbd><span>{"640 × 480"}</span></>;')).not.toContain("no-icon-glyphs");
  });
});
