// #19194: rented machines. The hub holds the money limit per project and one record per rental, both in the
// project's metadata. It decides whether one may start, so two starts at once never spend the same dollar.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { DAY_MS, DEFAULT_HOUR_CEILING, MONTH_MS, SILENT_MS, STOP_LATER_MS, costOf, creditRefusal, endsAt, inUnit, promised, refusal, spentSince } from "../../lib/rent/money.mjs";
import { providerOf } from "../../lib/rent/providers.mjs";
import { balanceRefusal, shownProviders, takeReading } from "./rent-providers.mjs";
import { isOrchestrator } from "../project-lead.mjs";

const KEEP_ROWS = 300, KEEP_MS = 400 * DAY_MS;
const words = max => z.string().trim().max(max);
const money = z.number().finite().positive().max(1000);
const START = z.object({ card: z.number().int().positive(), gpu: words(80).min(1), provider: words(40).min(1), priceHour: money,
  maxMs: z.number().int().min(60_000).max(DAY_MS) });
const SIGN = z.object({ id: words(40), machineId: words(80).optional(), priceHour: money.optional() });
const END = z.object({ id: words(40), why: words(200).min(1) });
const ONE = z.object({ id: words(40).min(1) });
const CHECKED = z.object({ id: words(40).min(1), off: z.boolean().default(true) });
const LIMIT = z.object({ day: z.number().finite().min(0).max(1000).optional(), hour: money.optional(), credits: z.number().finite().min(0).max(100_000).optional(), note: words(500).optional() })
  .refine(({ day, credits }) => day !== undefined || credits !== undefined, "needs dollars or credits");

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const read = (fields, value) => {
  const parsed = fields.safeParse(value);
  if (!parsed.success) fail(400, `invalid ${parsed.error.issues[0].path.join(".") || "request"}: ${parsed.error.issues[0].message}`);
  return parsed.data;
};

// A machine nobody speaks for ends by its own lease. Its cost stops counting then; a later sign takes this back.
function settle(rows, now) {
  let changed = false;
  for (const row of rows) {
    // A session rented this one itself and gives no signs. After its time it counts no further, and nobody claims to know that it is off.
    if (row.bySession) {
      if (row.endedAt || now <= row.deadline) continue;
      Object.assign(row, { endedAt: row.deadline, why: "its time is over, and nobody said that it is off", confirmed: false });
      changed = true;
      continue;
    }
    if (row.endedAt || now - row.lastSign < SILENT_MS) continue;
    Object.assign(row, { endedAt: Math.min(now, row.lastSign + SILENT_MS), why: "no sign of life any more", confirmed: false });
    changed = true;
  }
  return changed;
}

/** Nobody saw this one go and nobody has looked, so it may still cost. Everybody is told until one of both happens. */
const unsure = row => !!row.endedAt && !row.confirmed && !row.checked;

// What a session rented itself has no later stop by the service, so its latest end is the time that was allowed.
function shown(row, now) {
  const service = providerOf(row.provider);
  return { ...row, running: !row.endedAt, unsure: unsure(row), cost: costOf(row, now), silentMs: row.bySession ? 0 : now - row.lastSign,
    ownStop: service?.ownStop ?? true, site: service?.site ?? "", latestEnd: row.deadline + (row.bySession ? 0 : STOP_LATER_MS) };
}

function view(project, rent, now, titleOf) {
  const rows = inUnit(rent.rows, "dollars"), limit = rent.limit ?? null, spentDay = spentSince(rows, now - DAY_MS, now);
  const paidInCredits = inUnit(rent.rows, "credits"), creditsDay = spentSince(paidInCredits, now - DAY_MS, now);
  return { project, now, limit, spentDay, spentMonth: spentSince(rows, now - MONTH_MS, now),
    left: Math.max(0, (limit?.day || 0) - spentDay - promised(rows, now)),
    credits: { day: creditsDay, month: spentSince(paidInCredits, now - MONTH_MS, now), left: Math.max(0, (limit?.credits || 0) - creditsDay - promised(paidInCredits, now)) },
    rentals: rent.rows.map(row => ({ ...shown(row, now), title: titleOf(row.card) })).reverse() };
}

// The owner of the hub or of the project. Somebody who may only approve cannot raise what a project may spend.
const ownerPerson = (ctx, auth, project) => auth?.identity?.kind === "human" && !auth.warning && ctx.scopeAllows(auth.identity, project, "owner");

function mayset(ctx, auth, project, by, note) {
  if (ownerPerson(ctx, auth, project)) return;
  if (!isOrchestrator(ctx, project, by)) fail(403, "Only the owner or the project's orchestrator sets the money limit.");
  if (!note) fail(403, "The orchestrator needs the operator's yes in the note: --note \"<their words, and when>\"");
}

/** What running machines may still use at this service, over all projects: they share one balance. */
const keptAt = (state, provider, now) => Object.values(state.projectMeta).reduce((sum, meta) => sum + promised((meta?.rent?.rows ?? []).filter(row => row.provider === provider), now), 0);

function write(P, b, project, by, auth, ctx, rent, now) {
  if (P === "/rentals/limit") {
    const { day, hour, credits, note = "" } = read(LIMIT, b), before = rent.limit;
    mayset(ctx, auth, project, by, note);
    rent.limit = { day: day ?? before?.day ?? 0, hour: hour ?? before?.hour ?? DEFAULT_HOUR_CEILING, credits: credits ?? before?.credits ?? 0, by, note, at: now };
    return { limit: rent.limit };
  }
  if (P === "/rentals/start") {
    const { card, gpu, provider, priceHour, maxMs } = read(START, b);
    if (!ctx.state.tasks.some(task => task.id === card && ctx.canon(task.project) === project)) fail(400, `#${card} is not a card of ${project}`);
    const service = providerOf(provider), unit = service?.unit ?? "dollars";
    if (service?.kind === "models") fail(400, `${service.name} answers language models and rents no machines`);
    if (unit === "units") fail(409, `${service.name} says no price per card, so nobody can check what this may cost. Nothing is rented.`);
    const wanted = { project, limit: rent.limit, rows: inUnit(rent.rows, unit), priceHour, maxMs, now };
    const no = (unit === "credits" ? creditRefusal(wanted) : refusal(wanted))
      || (service ? balanceRefusal({ state: ctx.state, provider: service, kept: keptAt(ctx.state, service.name, now), priceHour, maxMs, now }) : "");
    if (no) fail(409, no);
    const row = { id: randomBytes(8).toString("hex"), project, card, by, provider, gpu, unit, bySession: service?.start === false, priceHour, maxMs, machineId: "",
      startedAt: now, lastSign: now, deadline: now + maxMs, endedAt: null, why: "", confirmed: false };
    rent.rows.push(row);
    rent.rows = rent.rows.filter((r, i, all) => !r.endedAt || unsure(r) || r.endedAt > now - MONTH_MS || (i >= all.length - KEEP_ROWS && r.endedAt > now - KEEP_MS));
    return { rental: shown(row, now), until: row.deadline };
  }
  const { id, ...said } = P === "/rentals/sign" ? read(SIGN, b) : P === "/rentals/stop" ? read(ONE, b) : P === "/rentals/checked" ? read(CHECKED, b) : read(END, b);
  const row = rent.rows.find(r => r.id === id);
  if (!row) fail(404, `${project} has no rental ${id}`);
  if (P === "/rentals/end") {
    if (!row.confirmed) Object.assign(row, { endedAt: row.endedAt ?? now, why: said.why, confirmed: true });
    return { rental: shown(row, now) };
  }
  // Only a wish: the hub has no key. The machine is gone when a computer with the key saw it go and said so.
  if (P === "/rentals/stop") {
    if (row.bySession) fail(409, `${row.by} rented this at ${row.provider} itself, so only that session or you at ${row.provider} can switch it off.`);
    if (!row.endedAt) row.stopAsked ??= { by, at: now };
    return { rental: shown(row, now) };
  }
  // A person looked at the service: `off`, or taken back. This switches nothing off, so it is refused while the machine still speaks.
  // Every look stays written down, the last one counts.
  if (P === "/rentals/checked") {
    if (auth?.identity ? auth.identity.kind !== "human" || auth.warning : auth?.mode !== "off") fail(403, "Only a person can say that they looked and it is off.");
    if (!row.endedAt) fail(409, `${row.gpu} at ${row.provider} is still running, so it cannot be written down as off.`);
    if (!row.confirmed && said.off === unsure(row)) {
      row.checked = said.off ? { by, at: now } : undefined;
      row.looks = [...row.looks ?? [], { by, at: now, off: said.off }];
    }
    return { rental: shown(row, now) };
  }
  if (row.confirmed) return { rental: shown(row, now), until: 0, stop: row.why, now };
  Object.assign(row, { lastSign: now, endedAt: null, why: "", checked: undefined }, said.machineId && { machineId: said.machineId }, said.priceHour && { priceHour: said.priceHour });
  const until = endsAt(row, { limit: rent.limit, rows: inUnit(rent.rows, row.unit ?? "dollars"), now });
  const stop = row.stopAsked ? `switched off by ${row.stopAsked.by}` : row.priceHour > (rent.limit?.hour || 0) ? "it costs more an hour than this project allows"
    : until > now ? "" : row.deadline <= now ? "its --max is over" : "the money limit of the day is reached";
  return { rental: shown(row, now), until, stop, now };
}

export async function routeRentals({ req, res, q, P, auth, ctx }) {
  if (P !== "/rentals" && !P.startsWith("/rentals/")) return false;
  const { state, json } = ctx, now = ctx.now();
  const of = project => ({ limit: null, rows: [], ...state.projectMeta[project]?.rent });
  const keep = (project, rent) => {
    state.projectMeta[project] = { ...state.projectMeta[project], rent };
    ctx.markDirty();
    ctx.pushEventToStreams({ type: "rent.changed", project });
  };
  // The answer waits until it is stored: a hub that dies right after a start would not know of a machine that costs.
  const stored = async (project, id) => {
    try { await ctx.stored(); }
    catch (error) {
      process.stderr.write(`[trantor] ${P} is not saved: ${error.message}\n`);
      if (P !== "/rentals/start") fail(503, "The hub could not save this yet, and keeps trying.");
      const rent = of(project);
      keep(project, { ...rent, rows: rent.rows.filter(row => row.id !== id) });
      fail(503, "The hub could not save this start, so nothing is rented. Try again.");
    }
  };
  const show = project => {
    const rent = of(project);
    if (settle(rent.rows, now)) keep(project, rent);
    return view(project, rent, now, card => state.tasks.find(task => task.id === card)?.title ?? "");
  };
  try {
    if (P === "/rentals/providers" && req.method === "GET") return json(res, 200, { providers: shownProviders(state, now) });
    if (P === "/rentals/providers" && req.method === "POST") {
      takeReading(state, await ctx.body(req), auth?.identity?.name || "", now);
      ctx.markDirty();
      ctx.pushEventToStreams({ type: "rent.changed", project: "" });
      return json(res, 200, { providers: shownProviders(state, now) });
    }
    if (req.method === "GET" && P === "/rentals") {
      const project = ctx.canon(q.project || "");
      if (project) return ctx.canRead(auth, project) ? json(res, 200, show(project)) : json(res, 403, { error: "forbidden" });
      const projects = Object.keys(state.projectMeta).filter(name => state.projectMeta[name]?.rent && ctx.canRead(auth, name));
      const canLimit = Object.keys(state.projectMeta).filter(name => ownerPerson(ctx, auth, name));
      return json(res, 200, { projects: projects.map(show), canLimit });
    }
    if (req.method !== "POST" || !["/rentals/start", "/rentals/sign", "/rentals/end", "/rentals/stop", "/rentals/checked", "/rentals/limit"].includes(P)) return false;
    const b = await ctx.body(req), project = ctx.canon(String(b?.project || ""));
    if (!project || !ctx.canRead(auth, project)) fail(403, "This project is not available.");
    const rent = of(project);
    settle(rent.rows, now);
    const answer = write(P, b, project, auth?.identity?.name || String(b.by || ""), auth, ctx, rent, now);
    keep(project, rent);
    if (P !== "/rentals/sign") await stored(project, answer.rental?.id);
    return json(res, 200, answer);
  } catch (error) {
    if (!error.status) throw error;
    return json(res, error.status, { error: error.message });
  }
}
