// @vitest-environment happy-dom
// #19046: terminal_startup.rs answers herdr's start questions for this view while it holds herdr's output.
import { Terminal } from "@xterm/xterm";
import { expect, it } from "vitest";
import startup from "../../../src-tauri/src/terminal_startup.rs?raw";

const QUESTIONS = "\x1b[?1016$p\x1b[c";

function answersTo(output: string): Promise<string> {
  const term = new Terminal();
  let sent = "";
  term.onData(data => { sent += data; });
  return new Promise(resolve => term.write(output, () => { term.dispose(); resolve(sent); }));
}

it("answers a running program's questions, with the same words Rust uses for the held ones", async () => {
  const live = await answersTo(`\x1b[?1016l${QUESTIONS}`);
  expect(live).toBe("\x1b[?1016;2$y\x1b[?1;2c");
  const row = /static HOST_QUESTIONS[^=]*= \[(.*)\];/.exec(startup)?.[1] ?? "";
  const words = [...row.matchAll(/"([^"]*)"/g)].map(match => match[1]!.replace(/\\x1b/g, "\x1b"));
  expect(words[0]! + words[2]!).toBe(QUESTIONS);
  expect(words[1]! + words[3]!).toBe(live);
});

it("sends nothing for the held output Rust hands over, which has the questions taken out", async () => {
  expect(await answersTo("\x1b[?1016l\x1b[?2026h$ \x1b[?2026l")).toBe("");
});
