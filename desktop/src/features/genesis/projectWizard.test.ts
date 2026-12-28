import { describe, expect, it } from "vitest";
import { initialWizard, wizardReducer, canContinue, whatHappens, type WizardState, type Inspection } from "./projectWizard";
export const folderReport: Inspection = {
  folder: "/work/harbor", name: "harbor", exists: true, isFolder: true, empty: false,
  git: "none", project: null, nameTaken: null,
  big: [{ path: "models", bytes: 1000000000, patterns: ["models/"], partial: false }],
  restBytes: 71000000, files: [{ path: "README.md", bytes: 7000 }], sensitive: [".env"], incomplete: false,
};
describe("project wizard", () => {
  it("keeps the message and choices when going back", () => {
    let s = wizardReducer(initialWizard("/work"), { type: "path", path: "new" });
    s = wizardReducer(s, { type: "name", value: "My idea" });
    expect(s.folder).toBe("/work/my-idea");
    s = wizardReducer(s, { type: "next" });
    s = wizardReducer(s, { type: "message", value: "  Keep this exactly.\n" });
    s = wizardReducer(s, { type: "next" });
    s = wizardReducer(s, { type: "back" });
    expect(s.message).toBe("  Keep this exactly.\n");
    expect(s.path).toBe("new");
  });
  it("ignores a stale folder report and requires a completed inspection", () => {
    let s = wizardReducer(initialWizard("/work"), { type: "path", path: "folder" });
    s = wizardReducer(s, { type: "folder", value: "/work/harbor" });
    expect(canContinue(s)).toBe(false);
    expect(wizardReducer(s, { type: "inspected", requested: "/old", report: folderReport })).toBe(s);
    s = wizardReducer(s, { type: "inspected", requested: s.folder, report: folderReport });
    expect(canContinue(s)).toBe(true);
    expect(s.leaveOut).toEqual(["models/"]);
    expect(whatHappens(s)).toContain("1 GB");
    expect(whatHappens(s)).toContain("waits for you in Chat");
  });
  it("blocks already registered folders and taken names", () => {
    let s: WizardState = { ...initialWizard("/work"), step: 2 as const, path: "folder" as const, folder: "/work/harbor" };
    s = wizardReducer(s, { type: "inspected", requested: s.folder, report: { ...folderReport, project: "harbor" } });
    expect(canContinue(s)).toBe(false);
  });
  it("derives clone name but preserves explicit names and folders", () => {
    let s = wizardReducer(initialWizard("/work"), { type: "path", path: "clone" });
    s = wizardReducer(s, { type: "source", value: "git@example.test:team/my-site.git" });
    expect(s.name).toBe("my-site");
    expect(s.folder).toBe("/work/my-site");
    s = wizardReducer(s, { type: "folder", value: "/custom/place" });
    s = wizardReducer(s, { type: "name", value: "different" });
    expect(s.folder).toBe("/custom/place");
    expect(whatHappens(s)).toContain("copies the project");
  });
  it("requires something to review and describes review rather than a plain message", () => {
    let s: WizardState = { ...initialWizard("/work"), step: 3 as const, review: true };
    expect(canContinue(s)).toBe(false);
    s = wizardReducer(s, { type: "message", value: "Review this plan" });
    expect(canContinue(s)).toBe(true);
    expect(whatHappens(s)).toContain("crew reviews");
  });
});

describe("separate path drafts", () => {
  it("restores every path's own entries without leaking folder choices", () => {
    let s = wizardReducer(initialWizard("/work"), { type: "path", path: "folder" });
    s = wizardReducer(s, { type: "folder", value: "/work/harbor" });
    s = wizardReducer(s, { type: "inspected", requested: s.folder, report: folderReport });
    s = wizardReducer(s, { type: "message", value: "Folder instructions" });
    s = wizardReducer(s, { type: "file", path: "/work/harbor/app/HANDOFF.md" });
    s = wizardReducer(s, { type: "leaveOut", patterns: ["models/"], checked: false });
    s = wizardReducer(s, { type: "review", value: true });
    s = wizardReducer(s, { type: "permissions", value: "bypass" });
    s = wizardReducer(s, { type: "back" });
    s = wizardReducer(s, { type: "path", path: "new" });
    expect(s).toMatchObject({ name: "", folder: "", folderEdited: false, message: "", files: [], review: false, permissions: "ask", inspection: null });
    expect(canContinue(s)).toBe(false);
    s = wizardReducer(s, { type: "name", value: "bedtime" });
    s = wizardReducer(s, { type: "message", value: "New idea instructions" });
    s = wizardReducer(s, { type: "path", path: "clone" });
    expect(s).toMatchObject({ name: "", folder: "", source: "", message: "" });
    s = wizardReducer(s, { type: "source", value: "https://example.test/my-site.git" });
    expect(s).toMatchObject({ name: "my-site", folder: "/work/my-site" });
    s = wizardReducer(s, { type: "path", path: "folder" });
    expect(s).toMatchObject({ name: "harbor", folder: "/work/harbor", message: "Folder instructions", files: ["/work/harbor/app/HANDOFF.md"], leaveOut: [], review: true, permissions: "bypass", inspection: folderReport });
    s = wizardReducer(s, { type: "path", path: "new" });
    expect(s).toMatchObject({ name: "bedtime", folder: "/work/bedtime", message: "New idea instructions", files: [] });
    s = wizardReducer(s, { type: "path", path: "clone" });
    expect(s).toMatchObject({ name: "my-site", folder: "/work/my-site", source: "https://example.test/my-site.git", message: "" });
  });
  it("allows correction only before the project is made", () => {
    let s: WizardState = { ...initialWizard("/work"), phase: "failed", step: 4, name: "taken", folder: "/work/taken", message: "Keep this" };
    s = wizardReducer(s, { type: "back" });
    expect(s).toMatchObject({ phase: "editing", step: 2, name: "taken", folder: "/work/taken", message: "Keep this" });
    const made: WizardState = { ...s, phase: "failed", project: "taken" };
    expect(wizardReducer(made, { type: "back" })).toBe(made);
  });
});
