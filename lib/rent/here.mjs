// #19194: this computer's keys, providers and hubs, put together for the command and for the heartbeat.
import { sessionContext, signedGet, signedPost } from "../../hooks/lib/api.mjs";
import { machineLabel } from "../machine-label.mjs";
import { knownProjects, readConfig, resolveHub } from "../project.mjs";
import { creditsReader } from "./higgsfield.mjs";
import { rentKeeper } from "./keeper.mjs";
import { rentKey, vastAccounts } from "./key.mjs";
import { balanceReader } from "./reader.mjs";
import { runpod } from "./runpod.mjs";
import { vast } from "./vast.mjs";

function answered(reply) {
  if (reply.ok) return reply.json;
  // An older hub answers every path it does not know with "not found". An answer about a rental says which one.
  const old = reply.status === 404 && (!reply.json?.error || reply.json.error === "not found");
  const text = old ? "this hub does not know rented machines yet. Update the hub, then try again" : reply.json?.error || reply.reason || `HTTP ${reply.status}`;
  throw Object.assign(new Error(reply.status ? text : `the hub does not answer (${text}), and it holds the money limit`), { status: old ? undefined : reply.status });
}

/** The services this computer can rent at: those it has a key for. */
export function providersHere() {
  const key = rentKey(), accounts = vastAccounts();
  return [...(key ? [runpod({ key })] : []), ...(accounts.length ? [vast({ accounts })] : [])];
}

export const readRentals = async project => answered(await signedGet(`/rentals?project=${encodeURIComponent(project)}`, { project, timeoutMs: 8000 }));
export const readShown = async project => answered(await signedGet("/rentals/providers", { project, timeoutMs: 8000 })).providers;
export const sayReading = async (project, reading) => answered(await signedPost(`${resolveHub(project)}/rentals/providers`, { machine: machineLabel(readConfig()) || undefined, ...reading }, { project })).providers;

export function projectHub(project) {
  const post = async (path, body) => answered(await signedPost(path, { ...body, project }, { project }));
  return { start: body => post("/rentals/start", { ...body, by: sessionContext().session }), sign: body => post("/rentals/sign", body), end: body => post("/rentals/end", body),
    limit: body => post("/rentals/limit", body), balances: (provider, accounts) => sayReading(project, { provider, accounts }) };
}

/** Where this rental is written down: { rental, asked, silent }. Asks the hub for all that this computer may read, and for each
 *  project it knows, which may have a hub of its own. An id is a rental's or a machine's. */
export async function findRental(id, projects) {
  const everything = async () => answered(await signedGet("/rentals", { timeoutMs: 8000 })).projects;
  const [all, ...each] = await Promise.allSettled([everything(), ...projects.map(readRentals)]);
  const views = [...(all.value ?? []), ...each.flatMap(({ value }) => value ?? [])], asked = [...new Set(views.map(view => view.project))];
  return { rental: views.flatMap(view => view.rentals).find(row => row.id === id || row.machineId === id) ?? null, asked, silent: projects.filter(project => !asked.includes(project)) };
}

/** Every rental of the projects this computer knows. One hub that does not answer does not hide the others. */
export function everyHub(projects) {
  return {
    async rentals() {
      const answers = await Promise.allSettled(projects().map(readRentals));
      return answers.flatMap(({ value }) => value?.rentals ?? []);
    },
    end: (project, body) => projectHub(project).end(body),
    async say(reading) {
      const oneEach = new Map(projects().map(project => [resolveHub(project), project]));
      await Promise.allSettled([...oneEach.values()].map(project => sayReading(project, reading)));
    },
  };
}

/** For the heartbeat: ends machines that are over their time, and reads what is left at each service. */
export function keeperHere(project) {
  const hub = everyHub(() => [...new Set([project, ...knownProjects()])]);
  const keep = rentKeeper({ providers: providersHere, hub });
  const read = balanceReader({ readers: () => [...providersHere(), creditsReader()], say: hub.say });
  return () => Promise.all([keep(), read()]);
}
