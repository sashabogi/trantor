// A test waits for what it needs, never for a time it hopes is enough. The suite's own limit
// ends a wait that never comes true, and the lines below say which condition is still false.
const every = 50, sayAfter = 15_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/// Resolves with the first truthy answer of `check`. A throw counts as "not yet".
export async function eventually(check, what) {
  if (!what) throw new Error("say what the test waits for");
  const started = Date.now();
  let told = started, last = "";
  for (;;) {
    try { const answer = await check(); if (answer) return answer; last = ""; }
    catch (error) { last = error?.message || String(error); }
    if (Date.now() - told >= sayAfter) {
      told = Date.now();
      console.error(`  still waiting for ${what} after ${Math.round((told - started) / 1000)} s${last ? `: ${last}` : ""}`);
    }
    await sleep(every);
  }
}

/// Resolves when the child has ended, also when it already had.
export function ended(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise(resolve => child.once("exit", resolve));
}
