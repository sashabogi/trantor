// #19194: what rented machines cost and whether one more fits. Pure, used by the hub and by the command.
const HOUR = 3_600_000, MINUTE = 60_000;
/** The limit counts the last 24 hours. That keeps to it on every calendar day, wherever the reader lives. */
export const DAY_MS = 24 * HOUR;
export const MONTH_MS = 30 * DAY_MS;
export const DEFAULT_HOUR_CEILING = 3;
export const SIGN_MS = 30_000;
/** A machine that has not heard from its owner for this long ends itself. */
export const LEASE_MS = 5 * MINUTE;
/** Without a sign for this long the machine is over by its own lease, whoever failed to say so. */
export const SILENT_MS = 10 * MINUTE;
/** The service itself stops the machine this long after its --max, whoever else failed to. */
export const STOP_LATER_MS = 3 * MINUTE;

/** Dollars and credits are never added up. A record without a unit is in dollars. */
export const inUnit = (rows, unit) => rows.filter(row => (row.unit ?? "dollars") === unit);

export const dollars = amount => `$${amount.toFixed(2)}`;
export const minutes = ms => `${Math.round(ms / MINUTE)} min`;

/** What this rental cost between two moments. A running one costs until `to`. */
export function costBetween(row, from, to) {
  const ms = Math.min(row.endedAt ?? to, to) - Math.max(row.startedAt, from);
  return Math.max(0, ms) * row.priceHour / HOUR;
}
export const costOf = (row, now) => costBetween(row, 0, now);
export const spentSince = (rows, since, now) => rows.reduce((sum, row) => sum + costBetween(row, since, now), 0);

/** Money that running machines may still use until their --max. */
export const promised = (rows, now) => rows.filter(row => !row.endedAt)
  .reduce((sum, row) => sum + Math.max(0, row.deadline - now) * row.priceHour / HOUR, 0);

/** Why this machine may not start, in plain words, or "". */
export function refusal({ project, limit, rows, priceHour, maxMs, now }) {
  if (!limit?.day) return `${project} has no money limit for rented machines, so nothing is rented. A person sets one: trantor rent limit ${project} 5`;
  if (priceHour > limit.hour) return `This machine costs ${dollars(priceHour)} an hour, ${project} allows at most ${dollars(limit.hour)} an hour.`;
  const spent = spentSince(rows, now - DAY_MS, now), open = promised(rows, now), need = priceHour * maxMs / HOUR;
  const left = limit.day - spent - open;
  if (need <= left + 1e-9) return "";
  const busy = open > 0 ? `, ${dollars(open)} is kept for machines that are running` : "";
  return `${minutes(maxMs)} on this machine can cost ${dollars(need)}, and ${project} has ${dollars(Math.max(0, left))} left: `
    + `the limit is ${dollars(limit.day)} a day, ${dollars(spent)} went in the last 24 hours${busy}.`;
}

/** The same for a service that is paid in credits. They have no fixed price in dollars, so they have a limit of their own. */
export function creditRefusal({ project, limit, rows, priceHour, maxMs, now }) {
  const say = value => `${Math.round(value * 10) / 10} credits`;
  if (!limit?.credits) return `${project} has no credit limit for rented machines, so nothing is rented. A person sets one: trantor rent limit ${project} --credits 100`;
  const need = priceHour * maxMs / HOUR, spent = spentSince(rows, now - DAY_MS, now), left = limit.credits - spent - promised(rows, now);
  return need <= left + 1e-9 ? "" : `${minutes(maxMs)} on this machine can cost ${say(need)}, and ${project} has ${say(Math.max(0, left))} left: the limit is ${say(limit.credits)} a day, ${say(spent)} went in the last 24 hours.`;
}

/** When a running machine must end: its --max, or earlier when the day's money is used up. */
export function endsAt(row, { limit, rows, now }) {
  const left = (limit?.day || 0) - spentSince(rows, now - DAY_MS, now);
  return Math.min(row.deadline, now + Math.max(0, left) * HOUR / row.priceHour);
}

/** Machine names say all that is needed to end one without the hub: which rental, until when, for whom. */
const NAME = /^trantor-rent-([a-z0-9]{8,32})-(\d{10})-([a-z0-9-]*)$/;
const slug = project => project.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
export const machineName = ({ id, deadline, project }) => `trantor-rent-${id}-${Math.floor(deadline / 1000)}-${slug(project)}`;
export function readName(name) {
  const [, id, seconds, project] = NAME.exec(name || "") ?? [];
  return id ? { id, deadline: Number(seconds) * 1000, isFor: wanted => slug(wanted) === project } : null;
}
