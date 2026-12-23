// #17851: the loop of one seat. A clean turn end records which commit to check; the runner's main loop
// does the rest. Every step is on disk first, so a killed runner carries on where it was.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safePathSegment } from "../seat-worktree.mjs";
import { baseOf, seatCommit } from "./checkout.mjs";
import {
  cardNote, CHECKS_KIND, clean, contractOf, doneText, gaveUpText, greenWords, MAX_ROUNDS, movedByOthersAt, refusedText, roundsUsed,
  seatText, unclearText,
} from "./decide.mjs";
import { checkCommit, saveJson } from "./run.mjs";

const PLAIN_MAX = 280;    // today's limit for an outcome message
const RESULT_MAX = 1500;
const TRIES = 3;

class HubDown extends Error {}

const OFF = "checks were switched off, so the result is not used";

const isSession = (name, session) => !!name && name !== "all" && name !== session && !name.startsWith("hub:");

function readState(path) {
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    return { on: s.on === true, loops: Object(s.loops), jobs: Array.isArray(s.jobs) ? s.jobs : [], stopped: s.stopped || null };
  } catch { return { on: false, loops: {}, jobs: [], stopped: null }; }
}

class SeatChecks {
  /// api, notify, status, inbox, wakes and queue are the runner's own; nothing here talks to a model.
  constructor(options) {
    this.o = { check: checkCommit, beatMs: 30_000, lookMs: 5000, now: Date.now, ...options };
    this.dir = join(this.o.busDir, "seat-checks");
    this.file = join(this.dir, safePathSegment(`${this.o.seat}-${this.o.project}`));
    this.state = readState(this.file + ".json");
  }

  save() { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); saveJson(this.file + ".json", this.state); }

  owes() { return this.state.jobs.length > 0; }

  async card(id) {
    const r = await this.o.api(`/card?project=${encodeURIComponent(this.o.project)}&id=${id}`).catch(() => { throw new HubDown(); });
    if (r?.error || !r || !("task" in r)) throw new HubDown(r?.error);
    return r.task;
  }

  // One switch per project, kept by the hub. While it does not answer the last known value holds,
  // and a seat that never heard one stays off.
  async isOn() {
    const r = await this.o.api(`/projects/${encodeURIComponent(this.o.project)}/checks`).catch(() => ({ error: "no answer" }));
    const on = r?.error ? this.state.on : r?.on === true;
    if (on !== this.state.on) { this.state.on = on; this.save(); }
    return on;
  }

  /// At a clean turn end. False means the runner sends its done message as it always did.
  async turnEnded(turn) {
    try {
      const { stopped } = this.state;
      if (stopped && !(turn.card > 0)) this.queueCheck(stopped.card, stopped.secs, []);
      else if (stopped && stopped.card !== turn.card) this.tellStopped(stopped);
      if (!(turn.card > 0) || !await this.isOn()) return false;
      this.remember(turn);
      this.queueCheck(turn.card, turn.secs, turn.messages.map(m => m.id));
      return true;
    } catch (error) {
      this.o.log(`checks: could not record this turn (${error.message}), the done message goes out without them`);
      return false;
    }
  }

  /// covers: the messages this turn answered. The runner saves this job before it lets go of them, so
  /// after a crash in between they are known to be done.
  queueCheck(card, secs, covers) {
    this.state.stopped = null;
    this.state.jobs.push({ id: this.jobId(card), card, secs, covers, sha: this.o.ownBranch ? seatCommit(this.o.dir, this.o.seat) : "" });
    this.save();
  }

  jobId(card) { return `${card}-${this.state.loops[card]?.contract || 0}-${this.o.now()}`; }

  remember(turn) {
    const old = this.state.loops[turn.card];
    const { contract, fresh } = contractOf(turn.messages, this.o.session, old);
    const senders = turn.assigners.filter(a => isSession(a.from, this.o.session));
    const loop = old && !fresh ? old : { contract, rounds: [], asked: turn.asked, base: old?.base || "", assigners: [] };
    if (turn.base) loop.base = turn.base;
    // The answer goes to the newest message of each sender, a remark during a check included.
    for (const a of senders) {
      const known = loop.assigners.find(b => b.from === a.from);
      if (!known) loop.assigners.push({ from: a.from, id: a.id });
      else if (Number(a.id) > (Number(known.id) || 0)) known.id = a.id;
    }
    this.state.loops[turn.card] = loop;
  }

  // The seat went on with another card, so the stopped check has no later turn end to wait for.
  tellStopped(stopped) {
    this.state.stopped = null;
    this.say(stopped.card, stopped, "checks were stopped by a message and did not finish");
    delete this.state.loops[stopped.card];
    this.save();
  }

  say(card, { secs, asked, assigners }, checks) {
    this.state.jobs.push({ id: this.jobId(card), card, to: assigners, say: doneText({ session: this.o.session, secs, asked, checks }) });
  }

  /// From the main loop, before it waits for messages. Never throws.
  async tick() {
    try {
      this.dropCovered();
      await this.dropEnded();
      while (this.state.jobs.length) {
        const job = this.state.jobs[0];
        const next = await this.attempt(job);
        if (next === "later") return;
        if (next === "again") continue;
        this.state.jobs = this.state.jobs.filter(j => j !== job);
        this.save();
      }
    } catch (error) { this.o.log(`checks: ${error.stack || error}`); }
  }

  async attempt(job) {
    try { return await this.step(job); } catch (error) {
      if (error instanceof HubDown) { this.o.log("checks: the hub does not answer, trying again"); return "later"; }
      this.o.log(`checks: ${error.stack || error}`);
      job.errors = (job.errors || 0) + 1;
      if (job.errors > TRIES) return "done";
      if (job.errors === TRIES) {
        job.result = { gate: job.gate, sha: job.sha, outcome: "unclear", reason: `the check could not run: ${error.message}`, output: "" };
      }
      return "again";
    }
  }

  // Killed after this turn's job was saved and before the runner let go of its messages.
  dropCovered() {
    const covered = new Set(this.state.jobs.flatMap(j => j.covers || []));
    const queued = this.o.queue.get();
    if (queued.some(m => covered.has(m.id))) this.o.queue.set(queued.filter(m => !covered.has(m.id)));
  }

  // Somebody moved the card, or switched checks off, while the seat's red result was still queued.
  async dropEnded() {
    const wakes = this.o.queue.get().filter(m => m.kind === CHECKS_KIND);
    const on = !wakes.length || await this.isOn();
    for (const wake of wakes) {
      const task = await this.card(wake.card).catch(() => null);
      const running = task && ["doing", "testing"].includes(task.status) && movedByOthersAt(task, this.o.session) <= wake.movedAt;
      if (!task || (on && running)) continue;
      this.o.log(`checks: #${wake.card} is in ${task.status}${on ? "" : " and checks are off"}, its failed check is not sent to the seat`);
      // Whoever moved the card knows. Nobody has told the assigner about a check that failed and was then switched off.
      if (!on) this.say(wake.card, { secs: wake.secs, asked: wake.asked, assigners: wake.owedTo }, `${OFF}, the card is in ${task.status}`);
      this.o.queue.set(this.o.queue.get().filter(m => m !== wake));
      delete this.state.loops[wake.card];
      this.save();
    }
  }

  async step(job) {
    if (job.say) return this.tell(job, job.to, job.say, PLAIN_MAX);
    const loop = this.state.loops[job.card] ||= { contract: 0, rounds: [], asked: "", base: "", assigners: [] };
    const task = await this.card(job.card);
    const gate = task?.gate;
    if (!task) return this.finish(job, loop, "");
    this.readBack(job, task);
    const moved = !!job.did?.move;
    if (!await this.isOn()) return this.finish(job, loop, job.result ? `${OFF}, the card is in ${task.status}` : "");
    if (!gate && !moved) return this.finish(job, loop, "no checks named");
    if (task.status !== "testing" && !moved) {
      // A card still in doing is work in progress, so its rounds are kept.
      if (!job.result) return this.finish(job, loop, `checks not run, the card is in ${task.status}`, task.status === "doing");
      return this.finish(job, loop, "the card was moved, so its check result is not used");
    }
    if (job.result && this.outdated(job, loop)) return "again";
    if (job.result && (moved || job.result.gate === gate)) return this.conclude(job, loop, task, job.result);
    return this.run(job, loop, gate);
  }

  // The hub may have taken the update although its answer got lost. The card log tells.
  readBack(job, task) {
    if (!job.tried || job.did?.move) return;
    const landed = (task.log || []).some(e => e.by === this.o.session && Number(e.ts) > job.tried.after
      && String(e.text || "").startsWith(job.tried.line));
    if (!landed) return;
    job.movedAt = Number(task.updated) || this.o.now();
    (job.did ||= {}).move = true;
    this.save();
  }

  // A result belongs to one commit. This also covers one that waited on disk for the hub. A red that
  // is already on the card stands: the seat repairs whatever is there now.
  outdated(job, loop) {
    const now = this.o.ownBranch ? seatCommit(this.o.dir, this.o.seat) : "";
    if (!now || now === job.sha || (job.did?.move && job.result.outcome === "red")) return false;
    this.o.log(`checks: #${job.card} has a newer commit, checking that one`);
    if (job.round) loop.rounds.pop();
    for (const key of ["result", "round", "tried", "did", "refused"]) delete job[key];
    job.sha = now;
    job.changed = (job.changed || 0) + 1;
    if (job.changed > TRIES) {
      job.result = { gate: job.gate, sha: now, outcome: "unclear", output: "", reason: "the branch kept changing while it was checked" };
    }
    this.save();
    return true;
  }

  async run(job, loop, gate) {
    if (!job.sha) {
      job.result = { gate, sha: "", outcome: "unclear", output: "", reason: "the seat's folder is not on the seat's own branch" };
      return "again";
    }
    job.gate = gate;
    const since = this.o.now();
    const beat = () => this.o.status(`checking #${job.card}`, { phase: "working", phaseSince: since, card: job.card });
    const timer = setInterval(() => { void beat(); }, this.o.beatMs);
    timer.unref();
    await beat();
    try {
      const base = baseOf(this.o.dir, loop.base, job.sha);
      this.o.log(`checks: #${job.card} at ${job.sha.slice(0, 7)}: ${clean(gate)}`);
      const result = await this.o.check({ busDir: this.o.busDir, source: this.o.source, seatDir: this.o.dir, sha: job.sha, base, gate,
        askBase: !loop.rounds.some(r => r.gate === gate), limitMs: this.o.limitMs, tickMs: this.o.tickMs,
        stopReason: this.watch(job, loop, gate) });
      if (result.outcome === "red") {
        if (result.baseRed !== undefined) loop.baseRed = result.baseRed;
        result.baseRed = !!loop.baseRed;
      }
      for (const p of [...result.old || [], ...result.left || []]) {
        this.o.log(`checks: perhaps still running: ${p.pid} ${clean(p.command)}`);
      }
      return this.ran(job, loop, gate, result);
    } finally {
      clearInterval(timer);
      await this.o.status("idle", { phase: "idle", phaseSince: this.o.now() });
    }
  }

  // What ends a running or waiting check early. Looked up at most every few seconds.
  watch(job, loop, gate) {
    let last = 0;
    return async () => {
      if (this.o.now() - last < this.o.lookMs) return "";
      last = this.o.now();
      const queued = this.o.queue.get().filter(m => m.kind !== CHECKS_KIND);
      const messages = [...queued, ...await this.o.inbox().catch(() => [])];
      // A sender without a project after a colon is a person, not a session.
      const caller = from => loop.assigners.some(a => a.from === from) || !String(from).includes(":");
      if (messages.some(m => m.wake !== false && caller(m.from) && this.o.wakes(m))) return "message";
      if (!await this.isOn()) return "off";
      const task = await this.card(job.card).catch(() => null);
      if (task && task.status !== "testing") return "moved";
      return task && task.gate !== gate ? "gate" : "";
    };
  }

  ran(job, loop, gate, result) {
    if (result.outcome === "stopped" && result.reason === "message") {
      // No round is used. The next clean turn end checks the commit of that moment.
      this.o.log(`checks: #${job.card} stopped, a message for the seat goes first`);
      this.state.stopped = { card: job.card, secs: job.secs, asked: loop.asked, assigners: loop.assigners };
      return "done";
    }
    if (result.outcome === "stopped") return "again";
    job.result = { ...result, gate };
    this.save();
    return "again";
  }

  async conclude(job, loop, task, r) {
    if (r.outcome === "red") return this.red(job, loop, task, r);
    await this.count(job, loop, r, { green: loop.rounds.length ? "fixed" : "first-green", unclear: "not-seat" }[r.outcome]);
    const about = { session: this.o.session, card: job.card, asked: loop.asked, gate: r.gate, reason: r.reason, r };
    const note = cardNote({ kind: r.outcome, r, gate: r.gate, reason: r.reason });
    await this.move(job, task, { note });
    const refused = job.refused ? `The hub refused the note on the card: ${job.refused}` : "";
    if (r.outcome === "green") return this.finish(job, loop, [greenWords(r), refused].filter(Boolean).join(". "));
    await this.tell(job, await this.answerable(loop), [unclearText(about), refused].filter(Boolean).join("\n"), RESULT_MAX);
    return this.end(job);
  }

  async red(job, loop, task, r) {
    if (!job.round) {
      job.round = 1 + roundsUsed({ local: loop.rounds, task, contract: loop.contract, since: movedByOthersAt(task, this.o.session) });
      loop.rounds.push({ sha: r.sha, exit: r.exit, counts: r.counts, gate: r.gate, at: this.o.now() });
      this.save();
    }
    const last = job.round >= MAX_ROUNDS;
    const note = cardNote({ kind: "red", round: job.round, contract: loop.contract, r, gate: r.gate });
    await this.move(job, task, { status: last ? "failed" : "doing", note });
    loop.rounds.at(-1).at = job.movedAt;
    await this.count(job, loop, r, last ? "gave-up" : "red");
    if (job.refused) {
      const text = refusedText({ session: this.o.session, card: job.card, refused: job.refused, round: job.round, gate: r.gate, r,
        asked: loop.asked });
      await this.tell(job, await this.answerable(loop), text, RESULT_MAX);
      return this.end(job);
    }
    if (last) {
      const text = gaveUpText({ session: this.o.session, card: job.card, rounds: loop.rounds.slice(-MAX_ROUNDS), gate: r.gate, r,
        asked: loop.asked });
      await this.tell(job, await this.answerable(loop), text, RESULT_MAX);
      return this.end(job);
    }
    const logFile = this.keepOutput(r.output);
    const id = `checks-${job.card}-${loop.contract}-${job.round}`;
    const queued = this.o.queue.get();
    if (!queued.some(m => m.id === id)) {
      this.o.queue.set([...queued, { id, from: this.o.session, to: this.o.session, card: job.card, kind: CHECKS_KIND, ts: this.o.now(),
        contract: loop.contract, owedTo: loop.assigners, movedAt: job.movedAt, asked: loop.asked, secs: job.secs,
        text: seatText({ card: job.card, round: job.round, r, gate: r.gate, logFile }) }]);
    }
    this.o.log(`checks: #${job.card} failed, round ${job.round} of ${MAX_ROUNDS}, back to the seat`);
    return "done";
  }

  // For the trial. A hub that refuses it costs a number, never the result.
  count(job, loop, r, result) {
    const key = [this.o.session, job.card, loop.contract, r.sha, job.round || 0, result].join(" ");
    return this.once(job, "count", () => this.o.api(`/projects/${encodeURIComponent(this.o.project)}/checks`, { result, key })
      .catch(() => { throw new HubDown(); }));
  }

  keepOutput(output) {
    try { writeFileSync(this.file + ".log", output, { mode: 0o600 }); return this.file + ".log"; } catch { return ""; }
  }

  async finish(job, loop, checks, keep = false) {
    const text = doneText({ session: this.o.session, secs: job.secs, asked: loop.asked, checks });
    await this.tell(job, loop.assigners, text, checks ? RESULT_MAX : PLAIN_MAX);
    return keep ? "done" : this.end(job);
  }

  end(job) { delete this.state.loops[job.card]; return "done"; }

  /// A result somebody has to act on needs a reader, also when the contract came from the hub itself.
  async answerable(loop) {
    if (loop.assigners.length) return loop.assigners;
    const from = await this.o.orchestrator();
    return isSession(from, this.o.session) ? [{ from }] : [];
  }

  async once(job, name, act) {
    if (job.did?.[name]) return;
    await act();
    (job.did ||= {})[name] = true;
    this.save();
  }

  async tell(job, pairs, text, max) {
    for (const pair of pairs) {
      // The same key after a restart: a hub that already has the message answers with it and sends nothing.
      const key = `capture:checks:${this.o.session}:${job.id}`.replace(/\s+/g, "_");
      await this.once(job, `tell ${pair.from}`, async () => {
        const [failed] = await this.o.notify([pair], text, max, key);
        if (failed && !failed.error) throw new HubDown();
        if (failed) {
          await this.o.notify([pair], `#${job.card}: ${this.o.session} finished a turn. The hub refused the full message, `
            + "the result is on the card log.", PLAIN_MAX, key + ":short");
        }
      });
    }
    return "done";
  }

  /// The one change on the card: the note, with the move if there is one. A refusal is kept, not
  /// passed over, because nothing after it may act as if the card had moved.
  async move(job, task, change) {
    await this.once(job, "move", async () => {
      job.tried = { line: change.note.split("\n")[0], after: Math.max(0, ...(task.log || []).map(e => Number(e.ts) || 0)) };
      this.save();
      const r = await this.o.api("/task/update", { id: job.card, ...change, by: this.o.session }).catch(() => { throw new HubDown(); });
      job.movedAt = Number(r?.task?.updated) || this.o.now();
      if (r?.ok) return;
      job.refused = clean(r?.error || r?.code || "no reason given");
      this.o.log(`checks: the hub refused the update of #${job.card}: ${job.refused}`);
    });
  }
}

export const createSeatChecks = options => new SeatChecks(options);

/// Who hears how a turn ended. A turn that repairs a failed check is still owed to its assigner.
export const owedRows = message => (message.owedTo?.length ? message.owedTo : [message]);
