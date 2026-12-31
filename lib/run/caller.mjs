import { machineSshArgs } from "../machine-ssh-config.mjs";
// #18253: the caller's side of a job: starts the runner here or over SSH, passes its output on, and tells it
// when to go and when to stop.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { shellQuote } from "../../bin/crew/core.mjs";
import { BEAT_MS, eventFilter } from "./link.mjs";
import { fetchFiles, localRunner, pushFiles, shipRunner, SSH_OPTIONS } from "./ship.mjs";

const STOP_MS = 20_000, CLOSE_MS = 5000;
// A connection of its own: one shared with other sessions would hide its loss, or end with theirs.
const OWN_CONNECTION = ["-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ClearAllForwardings=yes",
  "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];

const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise(done => { timer = setTimeout(done, ms); })]).finally(() => clearTimeout(timer));
};

/** The runner behind one process. Its own group keeps the terminal's Ctrl+C away: the runner is told instead,
 *  so it can still clean up. next() gives the runner's next event, or null when the process is gone. */
function connect(command, args, { order, out, say, signal }) {
  const token = randomBytes(12).toString("hex");
  const child = spawn(command, args, { detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const events = [], waiting = [];
  let gone = false;
  const give = event => { if (waiting.length) waiting.shift()(event); else events.push(event); };
  const closed = new Promise(done => {
    const end = () => { gone = true; for (const one of waiting.splice(0)) one(null); done(); };
    child.once("error", end);
    child.once("close", end);
    // A process the runner could not take along may keep the pipes open.
    child.once("exit", () => setTimeout(end, 1000).unref());
  });
  child.stdin.on("error", () => { /* close follows */ });
  const output = child.stdout.pipe(eventFilter(token, event => {
    if (event.say) say(event.say);
    else if (!event.begin) give(event);
  }));
  output.pipe(out, { end: false });
  // With its reader gone the output is thrown away, so the events behind it still arrive.
  out.once("error", () => output.resume());
  child.stderr.pipe(process.stderr, { end: false });
  const send = text => { if (child.stdin.writable) child.stdin.write(`${text}\n`); };
  const beat = setInterval(() => send(""), BEAT_MS);
  const stop = () => send(JSON.stringify({ stop: true }));
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });
  send(JSON.stringify({ ...order, token }));
  return {
    send: message => send(JSON.stringify(message)),
    next: () => new Promise(done => { if (events.length || gone) done(events.shift() ?? null); else waiting.push(done); }),
    async close() {
      clearInterval(beat);
      child.stdin.end();
      await within(closed, CLOSE_MS);
      if (!gone) child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    },
  };
}

// After a stop order the runner has a limited time to say that everything has ended.
async function lastEvent(runner, signal) {
  const event = runner.next();
  const overdue = new Promise(done => {
    const start = () => setTimeout(() => done(null), STOP_MS).unref();
    if (signal.aborted) start(); else signal.addEventListener("abort", start, { once: true });
  });
  return Promise.race([event, overdue]);
}

function outcome(event, signal) {
  if (event?.done) return event.done;
  if (event?.failed) return { exit: 1, error: event.failed };
  return signal.aborted ? { exit: 130, stopped: true, unsure: true } : { exit: 255, lost: true };
}

export async function runOnThisMachine({ command, cwd, env, limitMs }, { out, say, signal }) {
  const runner = connect(process.execPath, [localRunner], { order: { here: true, command, cwd, env, limitMs }, out, say, signal });
  try { return outcome(await lastEvent(runner, signal), signal); }
  finally { await runner.close(); }
}

/** Until `go` is sent the runner cannot start anything, so an error before it carries nothingRan. */
export async function runOnMachine({ target, project, key, root, listing, job, get }, { out, say, signal }) {
  const { ssh, runs } = target;
  let runner, tree;
  try {
    const script = await shipRunner({ ssh, root: runs, signal });
    const start = `exec "\${SHELL:-/bin/sh}" -lc ${shellQuote(`exec node ${shellQuote(script)}`)}`;
    const order = { root: runs, key, project, files: listing.files, links: listing.links, get, ...job };
    runner = connect("ssh", [...machineSshArgs(ssh, [...SSH_OPTIONS, ...OWN_CONNECTION]), ssh, start], { order, out, say, signal });
    const event = await lastEvent(runner, signal);
    if (!event?.ready) throw new Error(event?.failed || "the connection closed before the job could start");
    tree = event.ready;
    await pushFiles({ from: root, files: listing.files, ssh, to: tree, signal });
  } catch (error) {
    await runner?.close();
    throw Object.assign(error, { nothingRan: true });
  }
  try {
    runner.send({ go: true });
    const result = outcome(await lastEvent(runner, signal), signal);
    if (result.stopped || result.lost) return result;
    if (result.found?.length) {
      try { await fetchFiles({ from: tree, files: result.found, ssh, to: root, signal }); }
      catch (error) { return { ...result, found: [], getError: error.message }; }
    }
    // The copy goes only when every named --get file arrived. With no --get, or a name that did
    // not come back, the copy stays for the sweep (a day) — results deleted unasked were fault 8.
    const fetchedAll = get.length > 0 && !result.getError && get.every(path => result.found?.includes(path));
    runner.send({ fetched: fetchedAll });
    return result;
  } finally { await runner.close(); }
}
