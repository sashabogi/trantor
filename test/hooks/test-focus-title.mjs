#!/usr/bin/env node
// Focus card titles from operator prompts (#16829): trantor's own prompts never become a focus, and
// a title carries the operator's words, never [Image #n] markers or <pasted_content> tags.
import { focusText, isBoilerplatePrompt, operatorWords, titleFrom } from "../../hooks/lib/focus-title.mjs";

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (got === want) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}\n      got:  ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`); }
};
const title = (prompt) => { const t = focusText(prompt); return t ? titleFrom(t) : null; };

console.log("# focus title derivation");

// The handoff kickoff in all three wordings that exist in the tree.
eq("app kickoff prompt is not a focus", title("You have just taken over via handoff. Recap now per your instructions."), null);
eq("baton-pane kickoff is not a focus", title("You have just taken over via handoff. FIRST open every file it names as read-first — memory, PRD, TDD — before you answer or touch anything."), null);
eq("crew boot prompt is not a focus", title("You just joined (your arrival was announced on the bus). Read your card."), null);
eq("runner wake is not a focus", title("NEW BUS MESSAGE for you:\n[MacBook-Pro-M1:trantor]: Contract #16829 (medium)"), null);
eq("duty nudge directive is not a focus", title("MECHANICAL DUTY NUDGE REQUIREMENT (runner-enforced):\n- laptop:proj: #12"), null);
eq("a person asking about a handoff is still a focus", title("Why did the handoff recap not run this morning?"), "Why did the handoff recap not run this morning?");
eq("boilerplate check ignores a leading quote", isBoilerplatePrompt('"You have just taken over via handoff. Recap'), true);

// The two titles from the operator's screenshots.
eq("images then typed words",
  title("[Image #4]It seems ERAs are broken on the claims page. Can you look at why?"),
  "It seems ERAs are broken on the claims page.");
eq("images then a paste: the pasted words, no tag",
  title('[Image #10] [Image #11] <pasted_content id="f3a9">The session header shows the takeover prompt in every project. It should show the project.</pasted_content>'),
  "The session header shows the takeover prompt in every project.");
eq("typed words win over a paste beside them",
  title('Fix the failing deploy on netcup <pasted_content id="b2">error: ENOENT /srv/app/dist\n    at node:fs:1</pasted_content> [Image #2]'),
  "Fix the failing deploy on netcup");
eq("a paste that never closes still loses its tag",
  operatorWords('[Image #1] <pasted_content id="c9">logs keep rolling without an end'),
  "logs keep rolling without an end");
eq("screenshots alone are not a focus", title("[Image #1] [Image #2] [Image #3]"), null);
eq("a whole-prompt paste keeps its words (#10027, #11110)",
  title('<pasted_content id="1">Rework the usage panel so it reads the pinned hub</pasted_content>'),
  "Rework the usage panel so it reads the pinned hub");

// First real sentence.
eq("short opener is not the sentence", title("Hi. The login redirect loops after sign-in. Please fix it."), "Hi. The login redirect loops after sign-in.");
eq("versions and abbreviations do not split", title("Regression on 2.1.108 e.g. the terminal opens at the start of the session"), "Regression on 2.1.108 e.g. the terminal opens at the start of the session");
eq("politeness wrapper is dropped", title("can you fix the login redirect"), "fix the login redirect");
eq("capped at 120 characters", title("x".repeat(40) + " " + "y".repeat(200)).length, 120);

// Rules that were already there and must hold.
eq("acks are not a focus", title("sounds good!"), null);
eq("task notifications are not a focus", title("<task-notification> <task-id>bavlqfmzq</task-id>"), null);
eq("a bare slash command is not a focus", title("/compact"), null);
eq("a slash command's arguments are the focus", title("/review the hub status read path"), "the hub status read path");
eq("an absolute path is not a slash command", title("/Users/x/y/app.log has the stack trace"), "/Users/x/y/app.log has the stack trace");
eq("the ask drill is not a focus", title("TRANTOR ASK DRILL: answer with one option"), null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
