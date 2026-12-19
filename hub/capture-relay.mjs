const TICK_MS = 30_000;
const OPEN_MS = 60_000;
const DONE_MS = 600_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function statusCadence(status, now) {
  if (!status?.tickets?.length || status.tickets.some(ticket => ticket.status !== "done")) return OPEN_MS;
  return status.tickets.some(ticket => !ticket.live && Number.isFinite(Date.parse(ticket.done_at)) &&
    now - Date.parse(ticket.done_at) <= WEEK_MS) ? DONE_MS : Infinity;
}

export function createCaptureRelay({ service, intake, readStatuses, now = Date.now, log = console.error,
  enabled = true, disabledReason = "CAPTURE_RELAY_KEY is not set", timeoutMs = 10_000 }) {
  let running = false;
  let stopped = false;
  let timer;
  let announced = false;
  const failures = new Map();
  const checked = new Map();
  const controllers = new Set();

  async function bounded(action) {
    const controller = new AbortController();
    controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await Promise.race([action(controller.signal), new Promise((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("relay call stopped")), { once: true });
      })]);
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
    }
  }

  async function attempt(key, action) {
    if (stopped || now() < (failures.get(key)?.until ?? 0)) return;
    try {
      const result = await action();
      failures.delete(key);
      return result;
    } catch {
      const count = (failures.get(key)?.count ?? 0) + 1;
      failures.set(key, { count, until: now() + Math.min(DONE_MS, TICK_MS * 2 ** Math.min(count - 1, 5)) });
      // Service errors can echo authentication headers; never print their bodies or messages.
      log("[trantor] Capture relay call failed; backing off before retry");
    }
  }

  async function handoffs() {
    const sessions = await bounded(signal => service.pending(signal));
    for (const session of sessions) {
      await attempt(`handoff:${session.id}`, async () => {
        const claimed = await bounded(signal => service.claim(session.id, signal));
        if (!claimed) return;
        const receipt = await bounded(signal => intake(claimed, signal));
        if (stopped) return;
        await bounded(signal => service.complete(session.id, receipt, signal));
      });
    }
  }

  async function statuses() {
    const sessions = await bounded(signal => service.sessions(signal));
    const ids = new Set(sessions.map(session => session.id));
    for (const id of checked.keys()) if (!ids.has(id)) checked.delete(id);
    const due = sessions.filter(session => {
      const prior = checked.get(session.id);
      const cadence = statusCadence(session.status, now());
      return cadence !== Infinity && (prior === undefined || now() - prior >= cadence) && now() >= (failures.get(`status:${session.id}`)?.until ?? 0);
    });
    if (!due.length || stopped) return;
    const documents = await bounded(signal => readStatuses(due, signal));
    for (const session of due) {
      await attempt(`status:${session.id}`, async () => {
        const document = documents.get(session.id);
        if (!document) throw new Error("missing session status");
        await bounded(signal => service.status(session.id, document, signal));
        checked.set(session.id, now());
      });
    }
  }

  async function tick() {
    if (stopped || running) return { skipped: true };
    if (!enabled) {
      if (!announced) log(`[trantor] Capture relay off: ${disabledReason}`);
      announced = true;
      return { disabled: true };
    }
    running = true;
    try {
      // A heartbeat is attempted on every pass, including passes with failed work.
      try { await bounded(signal => service.heartbeat(signal)); }
      catch { log("[trantor] Capture relay heartbeat failed"); }
      await attempt("handoffs", handoffs);
      await attempt("statuses", statuses);
      return { skipped: false };
    } finally { running = false; }
  }

  return {
    tick,
    start() {
      if (timer || stopped) return;
      void tick();
      if (enabled) { timer = setInterval(() => { void tick(); }, TICK_MS); timer.unref(); }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const controller of controllers) controller.abort();
    },
  };
}
