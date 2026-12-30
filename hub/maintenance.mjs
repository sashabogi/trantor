import { setImmediate as breathe } from 'node:timers/promises';
import { measureSync } from '../lib/hub-diagnostics.mjs';

// Retain synchronous entry points used by routes. Timers drain the same steps in
// bounded slices, without starting another scan while the previous one is active.
export function drainMaintenance(steps) {
  let step;
  do { step = steps.next(); } while (!step.done);
  return step.value;
}

export function maintenanceJob(name, diagnostics, steps) {
  let running;
  async function run() {
    const iterator = steps();
    let done = false;
    while (!done) {
      await breathe();
      measureSync(diagnostics, `maintenance.${name}`, () => {
        const until = performance.now() + 8;
        do { done = iterator.next().done; } while (!done && performance.now() < until);
      });
    }
  }
  return Object.defineProperty(function () {
    if (!running) {
      running = run().finally(() => { running = null; });
      // Timer callers have no awaiter. Explicit callers still receive the rejection.
      running.catch(error => console.error(`[trantor] maintenance ${name} failed: ${error.message}`));
    }
    return running;
  }, 'name', { value: name });
}

export function measuredJob(diagnostics, name, operation) {
  return Object.defineProperty(function (...args) {
    return measureSync(diagnostics, `maintenance.${name}`, () => operation(...args));
  }, 'name', { value: operation.name || name });
}
