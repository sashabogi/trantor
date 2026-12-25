// Why `trantor open` or `trantor takeover` did not go through, in words for the person who clicked (#18233).

/** `bringIn`: the takeover can carry that session's conversation over. It can do so for Claude only. */
export type OpenRefusal = { text: string; outside: boolean; bringIn: boolean };

const OUTSIDE = /(\S+) \(process \d+ on [^)]*\) already runs in this folder outside Trantor/;

export function openRefusal(message: string): OpenRefusal {
  const raw = message.trim();
  const agent = OUTSIDE.exec(raw)?.[1];
  if (!agent) return { text: raw.replace(/^(?:trantor open(?: failed)?: )+/, ""), outside: false, bringIn: false };
  const bringIn = agent === "claude";
  const name = agent[0].toUpperCase() + agent.slice(1);
  const next = bringIn ? "Bring it in to go on with that conversation here. It closes in its own window." : "Close it there, then start again.";
  return { text: `${name} is already running in this folder outside Trantor, so nothing new was started. ${next}`, outside: true, bringIn };
}

const PLAIN: readonly [RegExp, string][] = [
  [/MID-TURN|in the project's pane is busy/, "That session is working right now. Wait until it's done, then try again."],
  [/claude sessions run in this directory/, "More than one Claude session runs in this folder. Close the ones you don't need, then try again."],
  [/no transcript has been written/, "That session has been quiet for over an hour, so its conversation can't be found. Write something in it, or close it and start again."],
  [/two live conversations here/, "This folder has more than one recent conversation, so it isn't clear which one to bring in. Close that session, then start again."],
];

type Answer = { reason?: string; stages?: string[] };
function answerOf(raw: string): Answer | null {
  try {
    // SAFETY: `trantor takeover --json` owns this shape; any other text is passed on as it is.
    return JSON.parse(raw) as Answer;
  } catch { return null; }
}

/** The CLI ended the session and then failed: say so, with the command that opens the conversation again. */
function afterEnding(stages: string[]): string | null {
  const failed = stages.find(stage => /^(?:open|adopt) failed: /.test(stage));
  if (!failed) return null;
  const why = openRefusal(failed.replace(/^(?:open|adopt) failed: /, ""));
  if (!stages.some(stage => stage.startsWith("ending Terminal session"))) return why.text;
  const resume = /claude --resume \S+/.exec(stages.slice(stages.indexOf(failed)).join("\n"))?.[0];
  const back = resume ? ` Its conversation is saved. In a terminal, ${resume} opens it again.` : "";
  return `That session was closed, but it did not open here: ${why.text.replace(/\.$/, "")}.${back}`;
}

export function takeoverProblem(raw: string): string {
  const answer = answerOf(raw);
  const stages = answer?.stages ?? [];
  const ended = afterEnding(stages);
  if (ended) return ended;
  const reason = answer?.reason ?? raw;
  const plain = PLAIN.find(([pattern]) => pattern.test(reason));
  // A bare code such as "no-checkout" says less than the CLI's last line.
  return plain?.[1] ?? openRefusal(/\s/.test(reason) ? reason : stages[stages.length - 1] ?? reason).text;
}
