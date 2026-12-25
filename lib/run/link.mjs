// #18253: the runner of `trantor run` talks to its caller over the pipes it already has. Orders go in as
// lines of JSON; events come out inside the output, behind a random token the command never sees.
import { writeSync } from "node:fs";
import { Transform } from "node:stream";

export const BEAT_MS = 10_000;
const MISSED_BEATS = 9;
const SIGN = 0x1e, NEWLINE = 10;
const startOf = token => Buffer.from(`\x1e${token}:`);

/** The runner's side: sends one event in one write, short enough that a pipe never tears it. */
export function teller(token) {
  return event => {
    try { writeSync(1, Buffer.concat([startOf(token), Buffer.from(`${JSON.stringify(event)}\n`)])); }
    catch { /* The caller is gone. hear() notices and ends the job. */ }
  };
}

/** The runner's side: what the caller sends. signal ends with "stopped" on a stop order, and with "lost"
 *  when the input ends or stays silent, which is how a cut connection looks from here. */
export function hear(input = process.stdin) {
  const end = new AbortController(), orders = [], waiting = [];
  let text = "", missed = 0;
  const finish = why => {
    end.abort(why);
    for (const give of waiting.splice(0)) give(null);
  };
  const take = line => {
    const order = JSON.parse(line);
    if (order.stop) finish("stopped");
    else if (waiting.length) waiting.shift()(order);
    else orders.push(order);
  };
  setInterval(() => { if (++missed > MISSED_BEATS) finish("lost"); }, BEAT_MS).unref();
  input.setEncoding("utf8");
  input.on("data", chunk => {
    missed = 0;
    const lines = (text + chunk).split("\n");
    text = lines.pop();
    for (const line of lines) if (line) take(line);
  });
  for (const event of ["end", "error", "close"]) input.on(event, () => finish("lost"));
  for (const name of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(name, () => finish("lost"));
  return {
    signal: end.signal,
    next: () => new Promise(give => {
      if (orders.length || end.signal.aborted) give(orders.shift() ?? null);
      else waiting.push(give);
    }),
  };
}

// The bytes at the end that may begin a token whose rest has not arrived yet.
function unfinished(buffer, start) {
  const at = buffer.lastIndexOf(SIGN), length = buffer.length - at;
  return at >= 0 && length < start.length && start.subarray(0, length).equals(buffer.subarray(at)) ? length : 0;
}

/** The caller's side: passes the command's bytes on and hands events to onEvent. What a login shell prints
 *  before the first event is dropped. */
export function eventFilter(token, onEvent) {
  const start = startOf(token);
  let held = Buffer.alloc(0), begun = false;
  return new Transform({
    transform(chunk, _encoding, done) {
      held = Buffer.concat([held, chunk]);
      for (;;) {
        const at = held.indexOf(start);
        const ready = at < 0 ? held.length - unfinished(held, start) : at;
        if (begun && ready) this.push(held.subarray(0, ready));
        held = held.subarray(ready);
        const end = at < 0 ? -1 : held.indexOf(NEWLINE);
        if (end < 0) return done();
        const event = JSON.parse(held.subarray(start.length, end).toString("utf8"));
        held = held.subarray(end + 1);
        begun = true;
        onEvent(event);
      }
    },
    flush(done) {
      if (begun && held.length) this.push(held);
      done();
    },
  });
}
