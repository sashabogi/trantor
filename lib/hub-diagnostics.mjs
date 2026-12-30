import { AsyncLocalStorage } from "node:async_hooks";
import { monitorEventLoopDelay, PerformanceObserver, constants } from "node:perf_hooks";

const stepObserver = new AsyncLocalStorage();
export const observeDiagnosticSteps = (observer, operation) => stepObserver.run(observer, operation);

// Long-lived by design (long-poll, SSE): never "slow", and never the cause of a stall.
const LONG_LIVED = new Set(["/poll", "/stream"]);

const clean = value => String(value || "unknown").replace(/[\r\n]/g, " ").slice(0, 160);

export function createHubDiagnostics({
  lagThresholdMs = 500,
  slowRequestThresholdMs = 1000,
  sampleIntervalMs = 100,
  logIntervalMs = 1000,
  now = Date.now,
  log = line => process.stdout.write(`${line}\n`),
  histogram = null,
  observerFactory = callback => new PerformanceObserver(callback),
} = {}) {
  const delay = histogram || monitorEventLoopDelay({ resolution: 20 });
  const inFlight = new Map();
  const counters = new Map();
  const counterLogs = new Map();
  let lastStep = null;
  let slowestSync = null;
  let lastLagLog = -Infinity;
  let lastSlowLog = -Infinity;
  let timer = null;
  let pendingCheck = null;
  let observer = null;
  const gcKinds = new Map([
    [constants.NODE_PERFORMANCE_GC_MAJOR, 'major'],
    [constants.NODE_PERFORMANCE_GC_MINOR, 'minor'],
    [constants.NODE_PERFORMANCE_GC_INCREMENTAL, 'incremental'],
    [constants.NODE_PERFORMANCE_GC_WEAKCB, 'weakcb'],
  ]);
  const recordDuration = (name, durationMs, bytes = 0) => {
    if (!slowestSync || durationMs > slowestSync.durationMs) {
      slowestSync = { name: clean(name), durationMs, bytes: Math.max(0, Number(bytes) || 0) };
    }
  };
  const recordGC = entries => {
    for (const entry of entries) {
      const kind = entry.detail.kind;
      recordDuration(`gc.${gcKinds.get(kind) || kind}`, entry.duration);
    }
  };

  const recordStep = (name, bytes) => {
    stepObserver.getStore()?.(clean(name));
    lastStep = { name: clean(name), bytes: Math.max(0, Number(bytes) || 0), at: now() };
  };

  const checkLag = () => {
    if (observer) recordGC(observer.takeRecords());
    const work = slowestSync;
    slowestSync = null;
    const durationMs = delay.max / 1e6;
    delay.reset();
    const at = now();
    const requests = [...inFlight.values()];
    for (const [req, detail] of inFlight) if (detail.endedAt) inFlight.delete(req);
    if (durationMs <= lagThresholdMs || at - lastLagLog < logIntervalMs) return;
    lastLagLog = at;
    const routes = requests
      .map(req => `${req.method} ${req.path} (${Math.max(0, Math.round((req.endedAt || at) - req.startedAt))}ms)`)
      .slice(0, 3)
      .join(", ");
    const step = lastStep
      ? `${lastStep.name} bytes=${lastStep.bytes} age=${Math.max(0, at - lastStep.at)}ms`
      : "none";
    log(`[trantor] event-loop stall ${Math.round(durationMs)}ms (>${lagThresholdMs}ms); inFlight=${routes || "none"}; lastStep=${step}; slowestSync=${work ? `${work.name} ${Math.round(work.durationMs)}ms bytes=${work.bytes}` : "none"}`);
  };

  return {
    recordStep,
    recordDuration,
    increment(name) {
      const key = clean(name);
      const total = (counters.get(key) || 0) + 1;
      counters.set(key, total);
      const at = now();
      if (at - (counterLogs.get(key) ?? -Infinity) >= logIntervalMs) {
        counterLogs.set(key, at);
        log(`[trantor] diagnostic counter ${key} total=${total}`);
      }
      return total;
    },
    counters: () => Object.fromEntries(counters),
    checkLag,
    beginRequest(req) {
      let path = "unknown";
      try { path = new URL(req.url, "http://x").pathname; } catch {}
      if (LONG_LIVED.has(path)) return;
      const key = String(req.headers?.["x-trantor-pubkey"] || "").slice(0, 8);
      const who = clean(`${req.socket?.remoteAddress || "unknown"}${key ? ` key:${key}` : ""}`);
      inFlight.set(req, { method: clean(req.method), path: clean(path), who, startedAt: now() });
    },
    endRequest(req, res) {
      const detail = inFlight.get(req);
      if (!detail) return;
      const endedAt = now();
      detail.endedAt = endedAt;
      const durationMs = endedAt - detail.startedAt;
      if (durationMs > slowRequestThresholdMs && endedAt - lastSlowLog >= logIntervalMs) {
        lastSlowLog = endedAt;
        const bodyBytes = Math.max(0, Number(req._bodyBytes ?? req.headers?.["content-length"]) || 0);
        log(`[trantor] slow request ${detail.method} ${detail.path} ${Math.round(durationMs)}ms (>${slowRequestThresholdMs}ms) body=${bodyBytes}B status=${res?.statusCode || 0} from=${detail.who}`);
      }
    },
    start() {
      if (timer) return;
      delay.enable();
      observer = observerFactory(list => recordGC(list.getEntries()));
      observer.observe({ entryTypes: ['gc'] });
      // GC entries arrive asynchronously in the check phase, after the timer that
      // first notices the pause. Its notification can itself queue a delivery,
      // so allow both check phases before sampling the histogram.
      timer = setInterval(() => {
        if (!pendingCheck) pendingCheck = setImmediate(() => {
          pendingCheck = setImmediate(() => {
            pendingCheck = null;
            checkLag();
          });
        });
      }, sampleIntervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (pendingCheck) clearImmediate(pendingCheck);
      pendingCheck = null;
      observer?.disconnect();
      observer = null;
      slowestSync = null;
      delay.disable();
    },
  };
}

export function measureSync(diagnostics, name, operation, bytes = 0) {
  if (!diagnostics) return operation();
  diagnostics.recordStep(name, bytes);
  const started = performance.now();
  try { return operation(); }
  finally { diagnostics.recordDuration?.(name, performance.now() - started, bytes); }
}
