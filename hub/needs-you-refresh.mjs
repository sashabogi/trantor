import { measureSync } from "../lib/hub-diagnostics.mjs";
import { prepareNeedsYou, selectNeedsYou, needsYouOrder } from './needs-you.mjs';

const EVENTS = /^(?:chat\.|ask\.|hold\.|proposal\.|capture\.|intake\.|request\.|identity\.|device\.|hub\.reload$|message$|created$|updated$|moved$|deleted$)/;
const WRITES = /^(?:\/task(?:\/|$)|\/send$|\/person-requests\/|\/session\/(?:chat$|answer$|prompt)|\/proposal(?:\/|$)|\/hold\/|\/claim$|\/capture\/|\/intake|\/people$|\/policy$|\/enroll$|\/revoke$|\/device\/)/;

function fingerprints(prepared, views) {
  const projects = new Map();
  for (const [name, view] of views) {
    for (const row of [...view.needsYou, ...view.toTry]) {
      if (!projects.has(row.project)) projects.set(row.project, []);
      projects.get(row.project).push(`${JSON.stringify(name)}:${prepared.signatures.get(row.id)}:${!!row.deferredUntil}`);
    }
  }
  return new Map([...projects].map(([project, rows]) => [project, rows.sort().join('\n')]));
}

export function createNeedsYouRefresh(ctx, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let previous = new Map(), views = new Map(), last = -Infinity, trailing, morning;
  function scheduleMorning() {
    clearTimer(morning);
    let next = Infinity;
    for (const row of ctx.state.requests) {
      if (row.type !== 'try' || row.state !== 'open') continue;
      for (const entry of Object.values(row.deferrals || {})) if (entry.until > ctx.now()) next = Math.min(next, entry.until);
    }
    if (Number.isFinite(next)) { morning = setTimer(refresh, next - ctx.now()); morning.unref(); }
  }
  function run() { return measureSync(ctx.diagnostics, "maintenance.needsYou.refresh", runWork); }
  function runWork() {
    trailing = null;
    last = ctx.now();
    const prepared = prepareNeedsYou(ctx);
    views = new Map();
    for (const identity of Object.values(ctx.state.identities)) {
      if (identity.kind !== 'human' || identity.revoked) continue;
      views.set(identity.name, selectNeedsYou(prepared, identity, '', last, false));
    }
    const current = fingerprints(prepared, views);
    for (const project of new Set([...previous.keys(), ...current.keys()])) {
      if (previous.get(project) !== current.get(project)) ctx.pushEventToStreams({ type: 'needs-you.changed', project, ts: last });
    }
    previous = current;
    scheduleMorning();
    void ctx.notifyNeedsYou?.();
  }
  function refresh() {
    if (trailing) return;
    const wait = last + 1000 - ctx.now();
    if (wait <= 0) run();
    else { trailing = setTimer(run, wait); trailing.unref(); }
  }
  const changed = event => { if (EVENTS.test(event.type)) refresh(); };
  const afterWrite = (method, path, status) => {
    if (['POST', 'PUT', 'DELETE'].includes(method) && status >= 200 && status < 300 && WRITES.test(path)) refresh();
  };
  function badgeCount(identity, muted = []) {
    const projects = views.get(identity.name)?.projects || [];
    return projects.reduce((count, p) => count + (muted.includes(p.project) ? 0 : p.needsYou), 0);
  }
  function activitySummary(identity, muted = []) {
    let first = null;
    for (const row of views.get(identity.name)?.needsYou || []) {
      if (!muted.includes(row.project) && (!first || needsYouOrder(row, first) < 0)) first = row;
    }
    return { count: badgeCount(identity, muted), first };
  }
  return { refresh, changed, afterWrite, badgeCount, activitySummary, close: () => { clearTimer(trailing); clearTimer(morning); } };
}
