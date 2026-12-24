// What the relay says about a failed Capture service call: a name built from the method and the route
// without ids or tokens, a reason built from the status, the network code or the error class and never
// from a message, and one line per kind of failure instead of one per try.

const HOUR_MS = 60 * 60 * 1000;
// A try due this long ago does not come: its work is gone, so its outage ends without a recovery line.
const GONE_MS = 15 * 60 * 1000;
const lastCall = new WeakMap();
const CODE = /^[A-Z0-9_]{1,64}$/;
const CLASS = /^[A-Za-z]{1,32}$/;

// The relay reads the name back when a call gave no answer, or an answer it could not use.
export const noteCall = (signal, call) => { lastCall.set(signal, call); };
export const callWith = signal => lastCall.get(signal);

export function serviceFailure(method, route, reason) {
  return Object.assign(new Error(`Capture service ${reason}`), { captureCall: `${method} ${route}`, captureReason: reason });
}

export function networkError(error) {
  for (const code of [error?.cause?.code, error?.code]) if (CODE.test(code ?? "")) return `network error ${code}`;
  return `network error ${CLASS.test(error?.name ?? "") ? error.name : "unknown error"}`;
}

// `call` names the service call the failing step was working on; without one the pass itself is named.
export function describeFailure(error, { key, timeoutMs, call }) {
  if (error?.captureCall) return { call: error.captureCall, reason: error.captureReason };
  const [pass, kind] = key.split(":");
  const named = call ?? (pass === "reply" ? `${kind} reply` : pass);
  if (error?.relayGaveUp) return { call: named, reason: `no answer within ${timeoutMs} ms` };
  if (error?.hubRefusal) return { call: named, reason: "refused by the hub" };
  if (error?.retryable) return { call: named, reason: "the hub could not save" };
  return { call: named, reason: CLASS.test(error?.name ?? "") ? error.name : "unknown error" };
}

export function span(ms) {
  const [days, hours, minutes, seconds] = [86_400_000, 3_600_000, 60_000, 1000].map(unit => Math.floor(ms / unit));
  const rest = (left, unit) => left ? ` ${left} ${unit}` : "";
  if (days) return `${days} d${rest(hours % 24, "h")}`;
  if (hours) return `${hours} h${rest(minutes % 60, "min")}`;
  if (minutes) return `${minutes} min${rest(seconds % 60, "s")}`;
  return `${Math.max(1, seconds)} s`;
}

export function createRelayLog({ log = console.error, now = Date.now, hourMs = HOUR_MS, goneMs = GONE_MS } = {}) {
  // One outage per call and reason: which work is still failing and when it is next tried.
  const outages = new Map();
  const times = count => `${count} time${count === 1 ? "" : "s"}`;
  const stamp = at => new Date(at).toISOString().replace(/\.\d+Z$/, "Z");

  function failed(key, { call, reason }, retryMs) {
    const at = now();
    for (const [kind, outage] of outages) {
      for (const [id, due] of outage.tries) if (due + goneMs <= at) outage.tries.delete(id);
      if (!outage.tries.size) outages.delete(kind);
    }
    const kind = `${call}: ${reason}`;
    let outage = outages.get(kind);
    const first = !outage;
    if (!outage) outages.set(kind, outage = { call, reason, count: 0, since: at, told: at, tries: new Map() });
    outage.count++;
    outage.tries.set(key, at + retryMs);
    const said = `${kind} (${times(outage.count)} since ${stamp(outage.since)}; next try in ${span(retryMs)})`;
    if (first) return log(`[trantor] Capture relay call failed: ${said}`);
    if (at - outage.told >= hourMs) { outage.told = at; log(`[trantor] Capture relay call still failing: ${said}`); }
  }

  function recovered(key) {
    const at = now();
    for (const [kind, outage] of outages) {
      if (!outage.tries.delete(key) || outage.tries.size) continue;
      outages.delete(kind);
      log(`[trantor] Capture relay call works again: ${outage.call} after ${span(at - outage.since)} (failed ${times(outage.count)} since ${stamp(outage.since)})`);
    }
  }
  return { failed, recovered };
}
