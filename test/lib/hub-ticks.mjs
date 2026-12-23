// #17931: the test's side of hub-ticks-preload.mjs.
export const TICKS_PRELOAD = new URL("./hub-ticks-preload.mjs", import.meta.url).href;

export function hubTicks(proc, ahead = 0) {
  const waiting = new Map();
  let asked = 0;
  proc.on("message", ({ id, error }) => {
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error)); else resolve();
  });
  proc.once("exit", () => { for (const { reject } of waiting.values()) reject(new Error("the hub ended before it answered")); });
  const ask = (name, later) => new Promise((resolve, reject) => {
    waiting.set(++asked, { resolve, reject });
    ahead += later;
    proc.send({ id: asked, name, later }, error => { if (error) reject(error); });
  });
  return {
    /// Moves the hub's clock `later` ms ahead, runs that timed work once and resolves when it is done.
    tick: (name, { later = 0 } = {}) => ask(name, later),
    /// Moves the hub's clock ahead and runs nothing.
    later: ms => ask("", ms),
    /// Give this to the next startTestHub so a restarted hub does not go back in time.
    get ahead() { return ahead; },
  };
}
