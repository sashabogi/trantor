import { expect, it } from "vitest";
import { openRefusal, takeoverProblem } from "./openRefusal";

const claude = "trantor open failed: trantor open: claude (process 4242 on ttys003) already runs in this folder outside Trantor. Nothing was started. Bring that conversation in with `trantor takeover alpha`, or end it first.";
const codex = "trantor open failed: — a line the CLI wrote first —\ntrantor open: codex (process 77 on ttys001) already runs in this folder outside Trantor. Nothing was started. End it first.";

it("offers to bring a Claude session in", () => {
  expect(openRefusal(claude)).toEqual({ outside: true, bringIn: true,
    text: "Claude is already running in this folder outside Trantor, so nothing new was started. Bring it in to go on with that conversation here. It closes in its own window." });
});
it("says to close a session it can't bring in", () => {
  expect(openRefusal(codex)).toEqual({ outside: true, bringIn: false,
    text: "Codex is already running in this folder outside Trantor, so nothing new was started. Close it there, then start again." });
});
it("passes any other reason on without the command names in front", () => {
  expect(openRefusal("trantor open failed: trantor open: herdr is not running")).toEqual({ outside: false, bringIn: false, text: "herdr is not running" });
  expect(openRefusal("no local checkout for alpha").text).toBe("no local checkout for alpha");
});

const answer = (reason: string, stages: string[] = [reason]) => JSON.stringify({ ok: false, stages, reason });
it.each([
  [answer("looks MID-TURN (transcript written 4s ago, gate 15s) — wait for the turn to finish, or --force"), "That session is working right now. Wait until it's done, then try again."],
  [answer("2 claude sessions run in this directory (pids 1, 2) — close the extras first; a takeover must know which conversation it is adopting"), "More than one Claude session runs in this folder. Close the ones you don't need, then try again."],
  [answer("a claude runs here but no transcript has been written in the last hour — nothing safe to adopt"), "That session has been quiet for over an hour, so its conversation can't be found. Write something in it, or close it and start again."],
  [answer("two live conversations here — pick one with --session <id>: a (20s ago) · b (30s ago)"), "This folder has more than one recent conversation, so it isn't clear which one to bring in. Close that session, then start again."],
  [answer("no-checkout", ["no local checkout for alpha (looked in /dev)"]), "no local checkout for alpha (looked in /dev)"],
  ["trantor takeover failed", "trantor takeover failed"],
])("says why a session was not brought in: %s", (raw, text) => {
  expect(takeoverProblem(raw)).toBe(text);
});
it("keeps the way back to a conversation that was ended and did not open", () => {
  const raw = answer("open-failed", ["ending Terminal session pid 1 (idle 15s gate passed)", "session ended cleanly", "open failed: trantor open: herdr is not running", "the conversation is safe on disk — recover by hand: claude --resume abc"]);
  expect(takeoverProblem(raw)).toBe("That session was closed, but it did not open here: herdr is not running. Its conversation is saved. In a terminal, claude --resume abc opens it again.");
});
it("names the other agent when the takeover found one that it can't bring in", () => {
  const raw = answer("open-failed", ["open failed: trantor open: codex (process 77 on ttys001) already runs in this folder outside Trantor. Nothing was started."]);
  expect(takeoverProblem(raw)).toBe("Codex is already running in this folder outside Trantor, so nothing new was started. Close it there, then start again.");
});
