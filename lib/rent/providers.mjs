// #19232: where we can rent, what is left there, and whether it is enough. Pure: used by the hub, the command and the session start.
const HOUR = 3_600_000;
/** A balance older than this is shown with its age, and no start may rely on it. */
export const FRESH_MS = HOUR;

// Higgsfield's own price list for one card, read on the date below. No call with a key answers it.
const HIGGSFIELD = [["L40S", 71], ["RTX PRO 6000", 98], ["H100", 120], ["H200", 134], ["B200", 176], ["B300", 197]].map(([gpu, hour]) => ({ gpu, hour }));

/** `unit`: what the balance is counted in. `start`: Trantor's own command rents there. `ownStop`: the service itself ends a machine at a set time. */
export const PROVIDERS = [
  { id: "runpod", name: "RunPod", short: "RunPod", kind: "machine", unit: "dollars", start: true, ownStop: true, site: "runpod.io", how: "trantor rent run" },
  { id: "vast", name: "Vast.ai", short: "Vast", kind: "machine", unit: "dollars", start: true, ownStop: false, site: "cloud.vast.ai", how: "trantor rent run --provider vast" },
  { id: "higgsfield", name: "Higgsfield", short: "Higgsfield", kind: "machine", unit: "credits", start: false, ownStop: true, site: "higgsfield.ai",
    how: "trantor rent open, then a Claude session with the Higgsfield connector", prices: HIGGSFIELD, pricesAt: Date.UTC(2026, 11, 31, 5) },
  { id: "colab", name: "Google Colab", short: "Colab", kind: "machine", unit: "units", start: false, ownStop: true, site: "colab.research.google.com", how: "by hand in Colab" },
  { id: "cerebras", name: "Cerebras", short: "Cerebras", kind: "models", unit: "dollars", start: false, ownStop: true, site: "cloud.cerebras.ai", how: "" },
];
export const providerOf = word => PROVIDERS.find(({ id, name, short }) => [id, name, short].some(known => known.toLowerCase() === String(word).trim().toLowerCase()));

export function amountText(value, unit) {
  if (unit === "dollars") return `$${value.toFixed(2)}`;
  const number = value.toLocaleString("en-US", { maximumFractionDigits: value < 100 ? 1 : 0 });
  return `${number} ${unit === "credits" ? "credits" : "compute units"}`;
}

export function ageText(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 1440)} days`;
}

export const cheapestOf = prices => prices.reduce((best, price) => (!best || price.hour < best.hour ? price : best), null);

function stateOf(reading, most, cheapest) {
  if (!reading) return "no account";
  if (most === null) return "not readable";
  return (cheapest ? most < cheapest.hour : most <= 0) ? "needs money" : "ready";
}

/** One service as everybody shows it. `reading`: { accounts: [{ name, amount }], at, by, byHand, error, prices, pricesAt }, or nothing. */
export function shownProvider(provider, reading, now) {
  const { id, name, short, kind, unit, start, how, site } = provider, accounts = reading?.accounts ?? [], known = accounts.length > 0;
  const own = reading?.prices?.length > 0, prices = own ? reading.prices : provider.prices ?? [], cheapest = cheapestOf(prices);
  // One account pays for one machine, so two nearly empty ones are not enough together.
  const most = known ? Math.max(...accounts.map(account => account.amount)) : null;
  return { id, name, short, kind, unit, start, how, site, state: stateOf(reading, most, cheapest), accounts,
    fresh: known && now - reading.at <= FRESH_MS && !reading.unread, amount: known ? accounts.reduce((sum, account) => sum + account.amount, 0) : null,
    at: known ? reading.at : null, ageMs: known ? Math.max(0, now - reading.at) : null, by: reading?.by ?? "", byHand: reading?.byHand === true,
    error: reading?.error ?? "", cheapest, prices, pricesAt: (own ? reading.pricesAt : provider.pricesAt) ?? null };
}

/** Why this start is too much for what is left there, or "". `kept`: what machines that already run there may still use. */
export function tooPoor({ provider, amount, kept = 0, priceHour, maxMs }) {
  const need = priceHour * maxMs / HOUR, left = Math.max(0, amount - kept), say = value => amountText(value, provider.unit);
  if (need <= left + 1e-9) return "";
  const busy = kept > 0 ? `, with ${say(kept)} kept for machines that are running` : "";
  return `${Math.round(maxMs / 60_000)} min on this machine can cost ${say(need)}, and ${provider.name} has ${say(left)} left${busy}. Nothing is rented. Add money at ${provider.site} first.`;
}

/** Whole dollars in a line, but the cents where they decide. */
export const shortDollars = amount => (amount < 10 ? `$${Math.max(0, amount).toFixed(2)}` : `$${Math.floor(amount)}`);

/** "RunPod $48, Vast $21": every service that rents machines and has a balance, in one line. */
export const rentLine = shown => shown.filter(({ kind, amount }) => kind === "machine" && amount !== null).map(({ short, amount, unit, state, ageMs }) => {
  const notes = [state === "needs money" && "too little for an hour", ageMs > FRESH_MS && `read ${ageText(ageMs)} ago`].filter(Boolean);
  return `${short} ${unit === "dollars" ? shortDollars(amount) : amountText(amount, unit)}${notes.length ? ` (${notes.join(", ")})` : ""}`;
}).join(", ");

/** What a project may spend, for the same line. */
export function limitText(project, limit) {
  const parts = [limit?.day && `$${limit.day}`, limit?.credits && amountText(limit.credits, "credits")].filter(Boolean);
  return parts.length ? `${project} may spend ${parts.join(" and ")} a day.` : `${project} has no daily limit yet, so nothing starts until a person sets one.`;
}
