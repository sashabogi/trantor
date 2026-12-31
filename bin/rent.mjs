// trantor rent: a rented graphics card for one job, within the money limit of the project (#19194).
import { realpathSync } from "node:fs";
import { constants } from "node:os";
import { ownerKey } from "../lib/identity.mjs";
import { gitRoot, knownProjects, resolveHub, resolveProject, resolveProjectInfo } from "../lib/project.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";
import { projectFiles, resultPath } from "../lib/run/files.mjs";
import { findRental, projectHub, providersHere, readRentals, readShown, sayReading } from "../lib/rent/here.mjs";
import { NO_KEY } from "../lib/rent/key.mjs";
import { dollars, minutes, readName } from "../lib/rent/money.mjs";
import { FRESH_MS, PROVIDERS, ageText, amountText, providerOf } from "../lib/rent/providers.mjs";
import { readingOf } from "../lib/rent/reader.mjs";
import { parseLimit } from "../lib/run/options.mjs";
import { parseRentArgs } from "../lib/rent/options.mjs";
import { rentRun } from "../lib/rent/run.mjs";

const say = text => console.error(`trantor rent: ${text}`);
const service = id => {
  const found = providersHere().find(provider => provider.id === id);
  if (!found) throw new Error(NO_KEY[id]);
  return found;
};

// The first signal switches the machine off and waits for it. A second one leaves, and the machine ends itself.
function endOnSignal() {
  const end = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => {
    if (end.signal.aborted) process.exit(128 + constants.signals[name]);
    say("switching the rented machine off, please wait");
    end.abort();
  });
  return end.signal;
}

async function run(argv) {
  const options = parseRentArgs(argv), cwd = realpathSync(process.cwd()), top = gitRoot(cwd), root = top ? realpathSync(top) : cwd;
  const inside = flag => path => {
    try { return resultPath(root, cwd, path); } catch (error) { throw new Error(error.message.replace("--get", flag)); }
  };
  const send = options.send.map(inside("--send")), get = options.get.map(inside("--get"));
  if (!top && !send.length) throw new Error("this folder is not a git project, so name what to send with --send <path>");
  const listing = send.length ? null : projectFiles(root);
  const paths = listing ? [...listing.files, ...listing.links.map(([path]) => path)] : send;
  if (options.private) say("private: only a machine in a data center is taken. It is still another company's computer");
  if (options.anyHost) say("--any-host: this can be the computer of a private person who can read everything on it. Send nothing you would not publish");
  const result = await rentRun({ options, root, paths, get }, { hub: projectHub(options.project), provider: service(options.provider), say, out: "inherit", signal: endOnSignal() });
  if (result.why) say(result.why);
  if (result.missing.length) say(`--get brought nothing back for ${result.missing.join(", ")}`);
  process.exitCode = result.exit || (result.missing.length ? 1 : 0);
}

function flagsOf(argv, known) {
  const rest = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) rest.push(argv[i]);
    else if (!Object.hasOwn(known, argv[i])) throw new Error(`unknown flag '${argv[i]}'`);
    else if (!known[argv[i]]) flags[argv[i]] = true;
    else if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) throw new Error(`${argv[i]} needs a value`);
    else flags[argv[i]] = argv[++i];
  }
  return { rest, flags };
}

const look = ({ by, at }, what) => `${by} checked on ${new Date(at).toLocaleString("en-US")} that it ${what}`;
const row = r => `${r.id}  #${r.card}  ${r.gpu}  ${amountText(r.priceHour, r.unit ?? "dollars")}/h  ${minutes((r.endedAt ?? r.startedAt + r.maxMs) - r.startedAt)}${r.running ? " at most" : ""}  ${amountText(r.cost, r.unit ?? "dollars")}  `
  + (r.running ? `running for ${r.by}` : `${r.why}${r.confirmed ? "" : r.checked ? ` (${look(r.checked, "is off")})` : ` (NOBODY SAW THE MACHINE GO, it may still cost${r.looks?.at(-1)?.off === false ? `. ${look(r.looks.at(-1), "still runs")}` : ""})`}`);

async function list(argv) {
  const { flags } = flagsOf(argv, { "--project": true, "--json": false }), project = flags["--project"] || resolveProject(process.cwd());
  const view = await readRentals(project), here = providersHere();
  const machines = (await Promise.all(here.map(async provider => (await provider.list()).map(({ machineId, name, gpu, status, priceHour, startedAt }) => (
    { provider: provider.name, machineId, name, gpu, status, priceHour, startedAt, ours: !!readName(name) }))))).flat();
  if (flags["--json"]) return console.log(JSON.stringify({ ...view, machines: here.length ? machines : null }));
  console.log(view.limit?.day ? `${project}: ${dollars(view.spentDay)} of ${dollars(view.limit.day)} in the last 24 hours, ${dollars(view.left)} left, at most ${dollars(view.limit.hour)} an hour, ${dollars(view.spentMonth)} in 30 days`
    : `${project}: no money limit, so nothing is rented for dollars. A person sets one: trantor rent limit ${project} 5`);
  if (view.limit?.credits) console.log(`${project}: ${amountText(view.credits.day, "credits")} of ${amountText(view.limit.credits, "credits")} in the last 24 hours`);
  for (const r of view.rentals.slice(0, 20)) console.log(`  ${row(r)}`);
  if (!here.length) return console.log("This computer has no key for a rental service, so it cannot see the machines themselves.");
  for (const { name } of here) {
    const there = machines.filter(m => m.provider === name);
    console.log(there.length ? `At ${name} now, for the whole account:` : `At ${name} nothing is running.`);
    for (const m of there) console.log(`  ${m.machineId}  ${m.name}  ${m.gpu}  ${dollars(m.priceHour)}/h  ${m.status}${m.ours ? "" : "  not started by Trantor"}`);
  }
}

const STATE = { ready: "ready", old: "ready when it was last read, NOT CHECKED since", "needs money": "NEEDS MONEY, too little for an hour of the cheapest card", "not readable": "the balance cannot be read", "no account": "no account connected" };

function serviceLine(p) {
  if (p.kind === "models") return `${p.name}: for models, not a machine. ${p.state === "no account" ? "No account connected." : ""}`;
  const accounts = p.accounts.length > 1 ? ` (${p.accounts.map(({ name, amount }) => `${name} ${amountText(amount, p.unit)}`).join(", ")})` : "";
  const read = p.at === null ? "" : `, ${p.byHand ? `entered by hand on ${new Date(p.at).toLocaleDateString("en-US")}` : `read ${ageText(p.ageMs)} ago`}${p.ageMs > FRESH_MS ? ", OLD" : ""}`;
  return [`${p.name}: ${p.amount === null ? "" : `${amountText(p.amount, p.unit)}${accounts}${read}. `}${STATE[p.state === "ready" && p.fresh === false ? "old" : p.state]}`,
    p.cheapest ? `from ${amountText(p.cheapest.hour, p.unit)} an hour (${p.cheapest.gpu})` : "no price list", p.start ? "" : `started by: ${p.how}`, p.error].filter(Boolean).join(". ");
}

/** What is left at every service, read anew where this computer has a key. */
async function providers(argv) {
  const { rest: [word], flags } = flagsOf(argv, { "--project": true, "--json": false }), project = flags["--project"] || resolveProject(process.cwd());
  if (word && !providerOf(word)) throw new Error(`Trantor knows ${PROVIDERS.map(({ name }) => name).join(", ")}`);
  for (const reading of await Promise.all(providersHere().map(provider => readingOf(provider)))) await sayReading(project, reading);
  const shown = (await readShown(project)).filter(({ id }) => !word || id === providerOf(word).id);
  if (flags["--json"]) return console.log(JSON.stringify({ providers: shown }));
  for (const p of shown) {
    console.log(serviceLine(p));
    if (word) for (const { gpu, hour } of p.prices) console.log(`  ${gpu}  ${amountText(hour, p.unit)}/h`);
  }
}

/** For a service without a key: a person or a session with its connector says what it saw there. */
async function balance(argv) {
  const { rest: [word, text], flags } = flagsOf(argv, { "--project": true }), found = providerOf(word ?? ""), amount = Number(text?.replaceAll(",", ""));
  if (!found || found.kind === "models" || !text || !(amount >= 0)) throw new Error("usage: trantor rent balance higgsfield|colab <what is left there>");
  if (found.start) throw new Error(`${found.name} is read with its key: trantor rent providers ${found.id}`);
  await sayReading(flags["--project"] || resolveProject(process.cwd()), { provider: found.id, accounts: [{ name: "", amount }], byHand: true });
  say(`${found.name} has ${amountText(amount, found.unit)}, entered now`);
}

/** Asks for the money before a session rents through its own connector, and writes the machine down. It starts nothing. */
async function open(argv) {
  const { flags } = flagsOf(argv, { "--provider": true, "--project": true, "--card": true, "--gpu": true, "--max": true }), found = providerOf(flags["--provider"] ?? "higgsfield");
  for (const flag of ["--project", "--card", "--gpu", "--max"]) if (!flags[flag]) throw new Error(`${flag} is missing`);
  if (!found || found.start) throw new Error(`rent open is for a service whose machines a session starts itself. Here: trantor rent run --provider ${found?.id ?? "runpod"}`);
  const price = found.prices?.find(({ gpu }) => gpu.toLowerCase() === flags["--gpu"].toLowerCase());
  if (!price) throw new Error(found.prices ? `${found.name} has ${found.prices.map(({ gpu }) => gpu).join(", ")}` : `${found.name} says no price per card, so nobody can check what this may cost`);
  const maxMs = parseLimit(flags["--max"]);
  const { rental } = await projectHub(flags["--project"]).start({ card: Number(flags["--card"].replace(/^#/, "")), gpu: price.gpu, provider: found.name, priceHour: price.hour, maxMs });
  say(`${price.gpu} at ${found.name} is allowed for ${minutes(maxMs)}, at most ${amountText(price.hour * maxMs / 3_600_000, found.unit)}. NOTHING IS RENTED YET.`);
  say(`Rent it with the connector for at most ${price.hour} credits an hour, one card, and stop it there when the job is done. Trantor cannot switch it off.`);
  say(`Then, or when it did not start: trantor rent close ${rental.id} --project ${flags["--project"]}`);
}

async function close(argv) {
  const { rest: [id], flags } = flagsOf(argv, { "--project": true }), project = flags["--project"] || resolveProject(process.cwd());
  const found = (await readRentals(project)).rentals.find(rental => rental.id === id);
  if (!found?.bySession) throw new Error(id ? `${project} has no machine ${id} that a session rented itself` : "usage: trantor rent close <id> [--project <p>]");
  const { rental } = await projectHub(project).end({ id, why: "switched off by the session that rented it" });
  say(`written down as off, this cost about ${amountText(rental.cost, rental.unit)}. Say what is left: trantor rent balance ${providerOf(rental.provider).id} <amount>`);
}

/** The rented machines Trantor started, as the services show them to this computer's keys. */
async function machinesHere(here) {
  return (await Promise.all(here.map(async provider => (await provider.list()).map(machine => ({ ...machine, provider, named: readName(machine.name) }))))).flat();
}

/** Ends one machine and tells the hub. `project` is "" when no hub this computer knows has it written down. */
async function endOne({ machineId, named, provider }, project) {
  const gone = await provider.end(machineId);
  say(gone ? `${machineId}${project && ` of ${project}`} is switched off` : `NOT CONFIRMED that ${machineId} is gone. Try again, or stop it at ${providerOf(provider.id).site}`);
  if (!gone) { process.exitCode = 1; return; }
  if (!project) return say("no hub was told, because this computer does not know its project. If the app still shows it, say there that you checked it");
  await projectHub(project).end({ id: named.id, why: "stopped by trantor rent stop" }).catch(error => say(`the hub was not told: ${error.message}`));
}

/** An id finds its project by itself, wherever this is run. */
async function stopOne(id, wanted, here) {
  const found = (await machinesHere(here)).filter(machine => machine.machineId === id || machine.named?.id === id);
  if (found.some(({ named }) => !named)) throw new Error(`${id} was not started by Trantor, so Trantor does not stop it`);
  const near = resolveProjectInfo(process.cwd()), projects = wanted ? [wanted] : [...new Set([...(near.via === "basename" ? [] : [near.project]), ...knownProjects()])];
  if (wanted && found.some(({ named }) => !named.isFor(wanted))) throw new Error(`${id} is not a machine of ${wanted}, so it is still running. Leave out --project and it is found by its id`);
  const { rental, asked, silent } = await findRental(id, projects);
  for (const machine of found) await endOne(machine, rental?.project ?? asked.find(machine.named.isFor) ?? "");
  if (found.length) return;
  if (rental?.confirmed) return say(`${id} of ${rental.project} is already off: ${rental.why}`);
  if (rental?.bySession) throw new Error(`${rental.by} rented ${id} at ${rental.provider} itself, so Trantor cannot switch it off. Do it at ${rental.site || rental.provider}, then: trantor rent close ${rental.id} --project ${rental.project}`);
  const looked = `Looked at ${here.map(({ name }) => name).join(" and ")} with the keys of this computer${asked.length ? `, and at the hub in ${asked.join(", ")}` : ""}.${silent.length ? ` No answer about ${silent.join(", ")}.` : ""}`;
  throw new Error(rental ? `${id} of ${rental.project} is written down, but no machine of it is there, and NOTHING WAS SWITCHED OFF. ${looked} Look at ${rental.site || rental.provider} yourself, another account may have it`
    : `no machine ${id} found, so NOTHING WAS SWITCHED OFF. ${looked} If it runs somewhere else, stop it at the service, or run this on the computer that rented it`);
}

async function stop(argv) {
  const { rest: [id], flags } = flagsOf(argv, { "--project": true, "--all": false }), wanted = flags["--project"];
  if (!id === !flags["--all"]) throw new Error("name one machine, or --all for every one of the project: trantor rent stop <id>|--all [--project <p>]");
  const here = providersHere();
  if (!here.length) throw new Error("This computer has no key for a rental service, so it cannot stop a machine. " + NO_KEY.runpod);
  if (id) return stopOne(id, wanted, here);
  const info = resolveProjectInfo(process.cwd()), project = wanted || info.project;
  if (!wanted && info.via === "basename") throw new Error("this folder belongs to no project, so NOTHING WAS SWITCHED OFF. Name the project: trantor rent stop --all --project <p>");
  const all = await machinesHere(here), chosen = all.filter(({ named }) => named?.isFor(project)), others = all.filter(({ named }) => named && !named.isFor(project)).length;
  if (!chosen.length) say(`${project} has no rented machine running at ${here.map(({ name }) => name).join(" or ")}${others ? `. ${others} of other projects ${others === 1 ? "is" : "are"} running, see trantor rent list` : ""}`);
  for (const machine of chosen) await endOne(machine, project);
}

async function limit(argv) {
  const { rest: [project, day], flags } = flagsOf(argv, { "--hour": true, "--credits": true, "--note": true });
  const amount = (text, name) => { if (!/^\d+(\.\d+)?$/.test(text ?? "")) throw new Error(`${name} takes dollars, for example 5`); return Number(text); };
  if (!project || (day === undefined && !flags["--credits"])) throw new Error("usage: trantor rent limit <project> [<dollars a day>] [--hour <dollars>] [--credits <credits a day>] [--note <the operator's yes>]");
  if (flags["--credits"] && !/^\d+$/.test(flags["--credits"])) throw new Error("--credits takes a whole number, for example 100");
  const body = { project, ...(day !== undefined && { day: amount(day, "the limit") }), ...(flags["--credits"] && { credits: Number(flags["--credits"]) }), ...(flags["--hour"] && { hour: amount(flags["--hour"], "--hour") }), ...(flags["--note"] && { note: flags["--note"] }) };
  let answer;
  // The person's own key only for a person at a terminal. A session signs as itself and quotes the operator's yes.
  if (process.stdin.isTTY && !body.note && !process.env.RELAY_AGENT && !process.env.CLAUDECODE) {
    const hub = resolveHub(project), response = await sfetchJson(`${hub}/rentals/limit`, { identity: await ownerKey(hub), payload: body, signal: AbortSignal.timeout(8000) });
    answer = await response.json();
    if (!response.ok) throw new Error(answer.error || `HTTP ${response.status}`);
  } else answer = await projectHub(project).limit(body);
  say(`${project} may rent for ${dollars(answer.limit.day)} a day, at most ${dollars(answer.limit.hour)} an hour, and for ${amountText(answer.limit.credits ?? 0, "credits")} a day`);
}

export async function main([action = "list", ...argv]) {
  const actions = { run, list, stop, limit, providers, balance, open, close };
  try {
    if (!Object.hasOwn(actions, action)) throw new Error("trantor rent run | list | stop | limit | providers | balance | open | close. More: trantor rent --help");
    await actions[action](argv);
  } catch (error) { say(error.message); process.exitCode = 1; }
}
