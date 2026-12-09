// #14997: a poll that reads what it read last time must hand back the very same objects, or every
// consumer re-renders (and every effect keyed on them re-runs) for nothing. keepSame walks the new
// value beside the old one and returns the old reference wherever the two are deeply equal, so
// unchanged rows keep their identity even when a neighbour changed.

/** What a poll reads: JSON as the hub and the Rust bridge send it. */
type Plain = null | undefined | boolean | number | string | readonly Plain[] | PlainRecord;
interface PlainRecord { readonly [key: string]: Plain }

const isRecord = (v: Plain): v is PlainRecord => v instanceof Object && Object.getPrototypeOf(v) === Object.prototype;

function share(prev: Plain, next: Plain): Plain {
  if (Object.is(prev, next)) return prev;
  if (Array.isArray(prev) && Array.isArray(next)) {
    let same = prev.length === next.length;
    const out = next.map((value, i) => {
      const kept = i < prev.length ? share(prev[i], value) : value;
      if (i >= prev.length || kept !== prev[i]) same = false;
      return kept;
    });
    return same ? prev : out;
  }
  if (isRecord(prev) && isRecord(next)) {
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(prev).length;
    const out: { [key: string]: Plain } = {};
    for (const key of keys) {
      const had = Object.prototype.hasOwnProperty.call(prev, key);
      out[key] = had ? share(prev[key], next[key]) : next[key];
      if (!had || out[key] !== prev[key]) same = false;
    }
    return same ? prev : out;
  }
  return next;
}

/** `next`, reusing every part of `prev` that is deeply equal to it; `prev` itself when nothing changed. */
export function keepSame<T>(prev: T, next: T): T {
  // SAFETY: callers pass parsed JSON (rows, records, primitives), which is what Plain names; share returns
  // prev, next, or a copy of next built key by key from values of the two, so the result has T's shape.
  return share(prev as Plain, next as Plain) as T;
}

export type Coalesced = { ask: () => void; stop: () => void };

/**
 * Runs `run` at once, then at most once per `ms` however often it is asked: a burst of hub events
 * becomes one read at the start and one at the end, never one per event.
 */
export function coalesce(run: () => void, ms: number): Coalesced {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = Number.NEGATIVE_INFINITY;
  let stopped = false;
  const fire = () => { timer = undefined; last = Date.now(); run(); };
  return {
    ask: () => {
      if (stopped || timer !== undefined) return;
      const wait = last + ms - Date.now();
      if (wait <= 0) fire();
      else timer = setTimeout(fire, wait);
    },
    stop: () => { stopped = true; if (timer !== undefined) clearTimeout(timer); timer = undefined; },
  };
}
