// #14809: the changelog parser behind the "What's new" sheet.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appSections, notesBlocks, sectionsSince } from "./changelog";

const MD = `# Changelog

Intro text that is not a section.

## Trantor 2.1.10 (2026-12-06)

- Ten

## CLI 0.18.170 (2026-12-06)

- CLI only

## CLI 0.18.165 and Trantor 2.1.9 (2026-12-05)

- Nine, shared with the CLI

## Trantor 2.1.8 (2026-12-04)

- Eight
`;

describe("appSections", () => {
  it("keeps only sections naming an app version, newest first by number not text", () => {
    expect(appSections(MD).map(s => s.version)).toEqual(["2.1.10", "2.1.9", "2.1.8"]);
    expect(appSections(MD)[1]).toMatchObject({ title: "CLI 0.18.165 and Trantor 2.1.9 (2026-12-05)", body: "- Nine, shared with the CLI" });
  });
});

describe("sectionsSince", () => {
  it("returns every version after the one last seen, up to the running one", () => {
    expect(sectionsSince(MD, "2.1.8", "2.1.10").map(s => s.version)).toEqual(["2.1.10", "2.1.9"]);
  });
  it("returns only the running version when nothing was seen before", () => {
    expect(sectionsSince(MD, null, "2.1.9").map(s => s.version)).toEqual(["2.1.9"]);
  });
  it("returns nothing for a version without a section", () => {
    expect(sectionsSince(MD, null, "2.1.11")).toEqual([]);
  });
});

describe("notesBlocks", () => {
  it("reads headings, bullets and paragraphs and skips blank lines and comments", () => {
    expect(notesBlocks("## Trantor 2.1.9\n\n- one\n* two\n<!-- hidden -->\nPlain line")).toEqual([
      { kind: "heading", text: "Trantor 2.1.9" },
      { kind: "item", text: "one" },
      { kind: "item", text: "two" },
      { kind: "para", text: "Plain line" },
    ]);
  });
});

describe("the repo CHANGELOG.md", () => {
  const real = readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8");
  it("has a section for the app version in package.json", () => {
    const version = /"version":\s*"([^"]+)"/.exec(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))?.[1] ?? "missing";
    expect(sectionsSince(real, null, version)).toHaveLength(1);
  });
  it("is written without dashes or exclamation marks", () => {
    expect(real).not.toMatch(/[–—!]/);
  });
});
