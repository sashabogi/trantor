// #17918: the provider said no to one request. The turn ends there: the one who asked hears it once, in
// the provider's words, the text is not sent again by itself, and the seat takes the next card.
import { execFile } from "node:child_process";
import { classifyFailure } from "./classify-failure.mjs";
import { VERDICTS } from "./failure-rules.mjs";

const PROBES = { codex: ["login", "status"], claude: ["auth", "status", "--json"] };

/** True only when the CLI itself says it has no login. No probe, no CLI or no answer is not a no. */
export function signedOut(driver, { cwd, env = process.env, run = execFile } = {}) {
  if (!PROBES[driver]) return Promise.resolve(false);
  return new Promise(resolve => {
    run(driver, PROBES[driver], { cwd, env, timeout: 5000 }, (error, stdout) => {
      if (driver === "codex") return resolve(Number.isInteger(error?.code) && error.code !== 0);
      try { resolve(JSON.parse(stdout).loggedIn === false); } catch { resolve(false); }
    });
  });
}

/** The refusal this failed turn ended with, "auth" when a 403 turns out to be a missing login, or null. */
export async function refusedTurn({ exit, text, loginGone }) {
  const failure = classifyFailure(exit, text);
  if (failure.reason !== "refused") return null;
  if (failure.bare && await loginGone()) return { reason: "auth", ...VERDICTS.auth, matched: failure.matched };
  return failure;
}

export function refusedText({ session, said, asked = "", what = "this" }) {
  const tail = asked ? ` · asked: "${asked}"` : "";
  return `${session} did not do ${what}: the provider declined the request ("${said.slice(0, 110)}"). Not sent again. Reword it or give it to another seat; this one is free.${tail}`;
}

export function createRefusals({ session, loginGone, notify, orchestrator, alert, note, log }) {
  const told = new Set();
  return {
    /** Tells whoever asked and answers with the failure, or null when the turn failed in another way. */
    async settle({ exit, text, trigger = "", assigners = [], asked = "", card = 0 }) {
      const failure = await refusedTurn({ exit, text, loginGone });
      if (failure?.reason !== "refused") return failure;
      const said = failure.matched;
      log(`the provider declined this request, so it is not sent again: ${said}`);
      if (card) await note(card, `The provider declined this request: ${said}`);
      if (assigners.some(({ from }) => from && from !== session && from !== "all" && !from.startsWith("hub:"))) {
        await notify(assigners, refusedText({ session, said, asked }));
        return failure;
      }
      // Nobody asked for a kickoff or a pulse, and a pulse comes back: the lead hears each reason once.
      const key = asked ? "" : `${trigger}:${said}`;
      const lead = key && told.has(key) ? "" : await orchestrator();
      if (lead && lead !== session) await alert(lead, refusedText({ session, said, asked, what: asked ? "this" : `its ${trigger}` }));
      if (key) told.add(key);
      return failure;
    },
  };
}
