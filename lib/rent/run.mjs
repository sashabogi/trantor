// #19194: one job on a rented machine, from the money check to the proof that the machine is gone.
import { SIGN_MS, dollars, machineName, minutes } from "./money.mjs";
import { providerOf } from "./providers.mjs";
import { payer } from "./purse.mjs";
import { firstProcess, reach, rentalKey } from "./machine.mjs";

const wait = (ms, signal) => new Promise(done => {
  if (signal?.aborted) return done();
  const timer = setTimeout(end, ms);
  function end() { clearTimeout(timer); signal?.removeEventListener("abort", end); done(); }
  signal?.addEventListener("abort", end);
});
const clock = at => new Date(at).toTimeString().slice(0, 5);
/** Time kept before the end for bringing the results back. */
const fetchTime = maxMs => Math.min(3 * 60_000, maxMs / 5);

/** hub: { start, sign, end, balances } of one project. provider: see runpod.mjs. Returns { exit, why, gone, missing, cost }. */
export async function rentRun({ options, root, paths, get }, { hub, provider, say, out, signal, signMs = SIGN_MS, stepMs = 3000, bootMs = 10 * 60_000, now = Date.now, connect = reach }) {
  const offer = await provider.price(options.gpu, { disk: options.disk, anyHost: options.anyHost }), { priceHour } = offer;
  const account = await payer({ provider, priceHour, maxMs: options.maxMs, now: now(), tell: accounts => hub.balances(provider.id, accounts) });
  const { rental } = await hub.start({ card: options.card, gpu: options.gpu, provider: provider.name, priceHour, maxMs: options.maxMs });
  const name = machineName(rental), result = { exit: 1, why: "", gone: false, missing: [], cost: 0 };
  say(`${options.gpu} at ${provider.name}${account && `, account ${account}`}, ${dollars(priceHour)} an hour, at most ${minutes(options.maxMs)} and ${dollars(priceHour * options.maxMs / 3_600_000)}`);

  const work = new AbortController(), all = new AbortController();
  const stop = why => { result.why ||= why; work.abort(); all.abort(); };
  const onSignal = () => stop("stopped by you");
  signal.addEventListener("abort", onSignal);
  if (signal.aborted) onSignal();
  let until = now() + options.maxMs, machine = null, asked = false, there = null, key = null, watching = true;
  let unknown = 0, money = false;

  const over = () => (money ? "the money limit of the day is reached" : "its --max is over");
  const sign = async () => {
    const answer = await hub.sign({ id: rental.id, machineId: machine?.machineId, priceHour: machine?.priceHour }).catch(error => error);
    // The hub answers a start only when it is stored, so this is a hub that lost its records. A machine nobody counts must not run on.
    unknown = answer?.status === 404 ? unknown + 1 : 0;
    if (unknown === 2) stop("the hub does not know this rental any more, so nobody would count what it costs");
    if (answer?.until && answer.rental) money = answer.until < answer.rental.deadline;
    if (answer?.until) until = Math.min(until, now() + answer.until - answer.now);
    if (answer?.stop) stop(answer.stop);
  };

  // Runs beside the job: says to the machine and to the hub that somebody is here, and ends the job in time.
  async function watch() {
    let next = 0, busy = false;
    // Never awaited in the loop: a hanging connection must not hold up the look at the clock.
    const beat = async () => {
      busy = true;
      await Promise.all([there?.alive(all.signal), sign()]);
      busy = false;
    };
    while (watching) {
      if (now() >= until) stop(over());
      else if (there && now() >= until - fetchTime(options.maxMs) && !work.signal.aborted) { result.why ||= over(); work.abort(); }
      if (now() >= next && !busy) {
        next = now() + signMs;
        void beat();
      }
      await wait(Math.min(1000, stepMs), all.signal);
      if (all.signal.aborted) return;
    }
  }

  let watcher = Promise.resolve();
  try {
    key = rentalKey();
    watcher = watch();
    asked = true;
    machine = await provider.start({ id: rental.id, name, offer, account, image: options.image, disk: options.disk, deadline: rental.deadline,
      publicKey: key.publicKey, script: firstProcess({ maxMs: options.maxMs, goodbye: provider.goodbye }) });
    say(`machine ${machine.machineId} is starting`);
    await sign();
    const bootEnd = now() + bootMs;
    let link = null;
    while (!link && !all.signal.aborted) {
      const seen = await provider.look(machine.machineId);
      if (!seen || ["EXITED", "ERROR", "TERMINATED"].includes(seen.status)) throw new Error("the rented machine ended before the job could start");
      machine = { ...machine, priceHour: seen.priceHour };
      const door = seen.ssh && connect({ ssh: seen.ssh, dir: key.dir });
      if (door && await door.alive(all.signal)) link = door;
      else if (now() >= bootEnd) throw new Error(`the rented machine could not be reached within ${minutes(bootMs)}`);
      else await wait(stepMs, all.signal);
    }
    if (link) {
      there = link;
      await link.send({ root, paths, signal: all.signal });
      say(`${paths.length} ${paths.length === 1 ? "file or folder" : "files"} sent, the job runs`);
      result.exit = await link.run({ command: options.command, out, signal: work.signal }).catch(error => { if (work.signal.aborted) return 1; throw error; });
      if (work.signal.aborted) result.exit ||= 1;
      for (const path of get) {
        if (all.signal.aborted || !await link.fetch({ root, path, signal: all.signal }).catch(() => false)) result.missing.push(path);
      }
    }
  } catch (error) {
    if (!all.signal.aborted) result.why ||= error.message;
    result.exit ||= 1;
  } finally {
    watching = false;
    all.abort();
    await watcher.catch(() => {});
    signal.removeEventListener("abort", onSignal);
    key?.remove();
    result.gone = await switchOff({ provider, machineId: machine?.machineId, name, asked }).catch(error => { result.endError = error.message; return false; });
    // The hub keeps counting a machine that nobody saw go.
    if (result.gone) {
      const ended = await sayEnd({ hub, body: { id: rental.id, why: result.why || (result.exit === 0 ? "the job is done" : `the job failed with exit ${result.exit}`) }, stepMs });
      result.cost = ended.rental?.cost ?? 0;
      say(`the machine is gone${ended.rental ? `, this cost about ${dollars(result.cost)}` : `. The hub does not know that (${ended.message}), so the app says that nobody saw it go`}`);
    } else {
      const at = clock(rental.deadline + 4 * 60_000);
      const { ownStop, site } = providerOf(provider.id);
      const latest = ownStop ? `and ${provider.name} stops it at ${at} at the latest` : `but ${provider.name} has no stop of its own, so make sure at ${site}`;
      say(`NOT CONFIRMED that the machine is gone${result.endError ? ` (${result.endError})` : ""}. It ends itself within 6 minutes without us, ${latest}. Look again: trantor rent list`);
    }
  }
  if (!result.gone) result.exit ||= 1;
  return result;
}

/** A hub that is just starting again hears of the end a little later. What it refuses stays refused. */
async function sayEnd({ hub, body, stepMs }) {
  for (let attempt = 1; ; attempt++) {
    const answer = await hub.end(body).catch(error => error);
    if (answer?.rental || attempt === 5 || (answer?.status && answer.status < 500)) return answer;
    await wait(stepMs);
  }
}

/** When the answer to our order was lost, the machine may exist all the same: its name finds it. */
async function switchOff({ provider, machineId, name, asked }) {
  if (machineId) return provider.end(machineId);
  if (!asked) return true;
  const ours = (await provider.list()).filter(machine => machine.name === name);
  for (const machine of ours) if (!await provider.end(machine.machineId)) return false;
  return true;
}
