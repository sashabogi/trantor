// @vitest-environment happy-dom
// #17577: an ask id in chat text ("ask #52923") is the ask while it is one of the operator's open
// asks, and opens it in the Inbox; every other #id stays the card link it always was.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publishOpenAsks } from "../../features/inbox/openAsks";
import type { Message } from "../../shared/api/client";
import type { OpenLinkDeps } from "../shell/openLink";
import { takeInboxItem } from "../shell/inboxIntent";
import { ChatLinks } from "./LinkContext";
import { Markdown } from "./Markdown";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEXT = "I filed the push question (ask #52923) on card #14306. Answer it in your Inbox.";
const open = (id: number): Message => ({ id, ts: 1, from: "orch:demo", to: "owner", project: "demo", kind: "ask", text: `❓ ask on #7: Ship ${id}?` });

let host: HTMLDivElement;
let root: Root;
const went: string[] = [];
const deps: OpenLinkDeps = {
  navigate: (screen, project) => { went.push(`${screen}:${project ?? ""}`); },
  openUrl: url => { went.push(`url:${url}`); },
  revealExternalPath: () => {},
  setIntent: () => {},
  openCard: (_project, id) => { went.push(`card:${id}`); },
  resolvePath: async (_project, raw) => ({ path: raw, dir: false, inside: true }),
};

beforeEach(async () => {
  publishOpenAsks("demo", []);
  went.length = 0;
  takeInboxItem();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root.render(<ChatLinks project="demo" navigate={deps.navigate} deps={deps}><Markdown text={TEXT} /></ChatLinks>); });
});
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); publishOpenAsks("demo", []); });

const askLink = () => [...host.querySelectorAll("a")].find(a => a.textContent === "#52923") ?? null;
const cardLink = () => [...host.querySelectorAll("a")].find(a => a.textContent === "#14306") ?? null;

describe("ask ids in chat text", () => {
  it("is the ask's link while the ask is open: it names the Inbox and opens that ask there", async () => {
    await act(async () => { publishOpenAsks("demo", [open(52923)]); });
    expect(askLink()?.getAttribute("data-link-kind")).toBe("ask");
    expect(askLink()?.getAttribute("title")).toBe("Answer ask #52923 in your Inbox");
    expect(cardLink()?.getAttribute("data-link-kind")).toBe("card");
    expect(cardLink()?.getAttribute("title")).toBe("Open card #14306");
    await act(async () => { askLink()?.click(); await Promise.resolve(); });
    expect(takeInboxItem()).toBe("message-52923");
    expect(went).toEqual(["inbox:"]);
    await act(async () => { cardLink()?.click(); await Promise.resolve(); });
    expect(went).toEqual(["inbox:", "card:14306"]);
  });

  it("follows the asks: a card link becomes the ask when it arrives, and a card again once answered", async () => {
    expect(askLink()?.getAttribute("data-link-kind")).toBe("card");
    await act(async () => { publishOpenAsks("demo", [open(52923)]); });
    expect(askLink()?.getAttribute("data-link-kind")).toBe("ask");
    await act(async () => { publishOpenAsks("demo", []); });
    expect(askLink()?.getAttribute("data-link-kind")).toBe("card");
    expect(askLink()?.getAttribute("title")).toBe("Open card #52923");
  });

  it("does not borrow an open ask from another project", async () => {
    await act(async () => { publishOpenAsks("elsewhere", [open(52923)]); });
    expect(askLink()?.getAttribute("data-link-kind")).toBe("card");
  });
});
