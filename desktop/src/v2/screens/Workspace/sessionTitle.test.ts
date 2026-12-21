import { describe, expect, it } from "vitest";
import { cleanTitle } from "../../../shared/Avatar";
import { cardLine, focusLine, isBoilerplatePrompt, sessionHeaderTitle } from "./sessionTitle";

// The prompts the app and the CLI type after a baton pass (succession KICKOFF_PROMPT, bin/baton-pane.mjs).
const KICKOFF = "You have just taken over via handoff. Recap now per your instructions.";
const KICKOFF_LONG = "You have just taken over via handoff. FIRST open every file it names as read-first — memory, PRD, TDD — before you answer or touch anything.";

describe("sessionHeaderTitle (#16829)", () => {
  it("never shows the takeover prompt: a fresh successor is named by its project", () => {
    expect(sessionHeaderTitle({ project: "trantor", prompts: [KICKOFF] })).toBe("trantor");
    expect(sessionHeaderTitle({ project: "crebral-health", prompts: [KICKOFF_LONG] })).toBe("crebral-health");
  });

  it("three projects after a handoff read differently", () => {
    const titles = ["trantor", "crebral-health", "crebral-capture"].map(project => sessionHeaderTitle({ project, prompts: [KICKOFF] }));
    expect(new Set(titles).size).toBe(3);
  });

  it("never uses operator messages as task metadata", () => {
    expect(sessionHeaderTitle({
      project: "crebral-health",
      prompts: [KICKOFF, "NEW BUS MESSAGE for you:\n[codex:crebral-health]: done", "It seems ERAs are broken on the claims page"],
    })).toBe("crebral-health");
  });

  it("prefers the card the session is on, cleaned of screenshot markers and paste tags", () => {
    expect(sessionHeaderTitle({
      project: "crebral-health",
      card: { title: "[Image #4]It seems ERAs are broken on the claims page" },
      prompts: ["an older prompt about something else"],
    })).toBe("crebral-health · It seems ERAs are broken on the claims page");
  });

  it("uses the board's summary over the raw title", () => {
    expect(sessionHeaderTitle({ project: "trantor", card: { title: "[Image #10] raw words from the operator", summary: "Fix the session header" } }))
      .toBe("trantor · Fix the session header");
  });

  it("falls past a card that was itself made from the takeover prompt", () => {
    expect(sessionHeaderTitle({ project: "trantor", card: { title: KICKOFF }, prompts: [KICKOFF, "Ship the usage read fix"] }))
      .toBe("trantor");
    expect(sessionHeaderTitle({ project: "trantor", card: { title: KICKOFF }, prompts: [KICKOFF] })).toBe("trantor");
  });

  it("an empty chat is the project; with no project either it is New chat", () => {
    expect(sessionHeaderTitle({ project: "trantor", prompts: [] })).toBe("trantor");
    expect(sessionHeaderTitle({ project: "", prompts: [] })).toBe("New chat");
  });

  it("cuts a long focus to one header line", () => {
    const title = sessionHeaderTitle({ project: "p", card: { title: "word ".repeat(80) } });
    expect(title.length).toBeLessThanOrEqual("p · ".length + 120);
    expect(title.endsWith("…")).toBe(true);
  });
});

describe("boilerplate prompts", () => {
  it("knows the prompts trantor types itself, quoted or not", () => {
    expect(isBoilerplatePrompt(KICKOFF)).toBe(true);
    expect(isBoilerplatePrompt(`  "${KICKOFF_LONG}`)).toBe(true);
    expect(isBoilerplatePrompt("You just joined (your arrival was announced)")).toBe(true);
    expect(isBoilerplatePrompt("NEW BUS MESSAGES for you:")).toBe(true);
    expect(isBoilerplatePrompt("MECHANICAL DUTY NUDGE REQUIREMENT (runner-enforced):")).toBe(true);
  });

  it("leaves a person's words about a handoff alone", () => {
    expect(isBoilerplatePrompt("Why did the handoff recap not run after you have just taken over?")).toBe(false);
    expect(focusLine("Fix the handoff banner")).toBe("Fix the handoff banner");
  });
});

describe("card titles made from operator messages", () => {
  it("strips [Image #n] and a paste tag cut off mid-attribute", () => {
    // The stored title from the operator's screenshot: the hub cut it inside the opening tag.
    expect(cleanTitle('[Image #10] [Image #11] <pasted_content id="f')).toBe("untitled");
    expect(cardLine({ title: '[Image #10] [Image #11] <pasted_content id="f' })).toBeNull();
  });

  it("keeps the pasted words when the wrapper closes", () => {
    expect(cardLine({ title: '[Image #1] <pasted_content id="a1">The build fails on netcup</pasted_content>' })).toBe("The build fails on netcup");
  });

  it("keeps a plain title and a comparison that is not a tag", () => {
    expect(cardLine({ title: "Retry when attempts < 3 and the hub is up" })).toBe("Retry when attempts < 3 and the hub is up");
  });
});

 it("uses a summarized focus card or handoff task, never raw Capture or shell text", () => {
  const raw = "sashabogojevic@MacBookPro trantor % trantor switch trantor --agent codex";
  expect(sessionHeaderTitle({ project: "trantor", prompts: [raw] })).toBe("trantor");
  expect(sessionHeaderTitle({ project: "trantor", card: { source: "session", title: raw } })).toBe("trantor");
  expect(sessionHeaderTitle({ project: "trantor", card: { source: "capture", title: "Alright, well, again, we switched" }, handoffTask: "Repair session switching" })).toBe("trantor · Repair session switching");
  expect(sessionHeaderTitle({ project: "trantor", card: { source: "session", title: raw, summary: "Repair session switching" } })).toBe("trantor · Repair session switching");
});
