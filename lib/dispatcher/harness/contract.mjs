import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync,
  rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalHash, deepFreeze } from "../snapshot.mjs";

export const ADAPTER_SCHEMA_VERSION = 1;
export const CREW_ADAPTER_VERSION = "crew-v3";
export const MANAGED_HEARTBEAT_MS = 30_000;
export const LEASE_SILENCE_MS = 10 * 60_000;

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = integer.min(1);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const resource = z.strictObject({
  kind: z.enum(["file", "tree"]), key: text, mode: z.enum(["read", "write"]),
});
const windowBound = z.strictObject({
  accountId: text,
  windowId: text,
  unit: z.literal("usdMicros"),
  maxInFlightCharge: integer,
});
const limits = z.strictObject({
  maxCalls: integer,
  maxSpendMicros: integer,
  estimateMicros: integer.default(0),
  heartbeatMs: positive.default(MANAGED_HEARTBEAT_MS),
  leaseSilenceMs: positive.default(LEASE_SILENCE_MS),
  windows: z.array(windowBound).default([]),
});
const resume = z.strictObject({
  previousGeneration: positive,
  previousLaunchToken: text,
  checkpointRef: text,
  cumulative: z.strictObject({ spentMicros: integer, calls: integer }),
});

export const LaunchInputSchema = z.strictObject({
  contract: z.record(text, z.unknown()),
  baseSha: sha,
  manifest: z.array(resource).max(100_000),
  launchToken: text,
  generation: positive,
  accountBindingRef: text,
  limits,
  resume: resume.optional(),
  attemptId: text.optional(),
  project: text.optional(),
  repoId: text.optional(),
  host: text.optional(),
  worktree: text.optional(),
});

export class HarnessError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
    this.status = status;
  }
}

export function normalizeLaunch(input) {
  const parsed = LaunchInputSchema.parse(input);
  const windows = parsed.limits.windows.map(window => `${window.accountId}\0${window.windowId}`);
  if (new Set(windows).size !== windows.length) {
    throw new HarnessError("schema_invalid", "launch window bounds must be unique", 422);
  }
  if (parsed.resume) {
    if (parsed.generation !== parsed.resume.previousGeneration + 1
      || parsed.launchToken === parsed.resume.previousLaunchToken) {
      throw new HarnessError("attempt_conflict", "resume requires a distinct token for the next generation");
    }
    if (parsed.resume.cumulative.spentMicros > parsed.limits.maxSpendMicros
      || parsed.resume.cumulative.calls > parsed.limits.maxCalls) {
      throw new HarnessError("budget_deferred", "cumulative usage exceeds the approved generation limits", 429);
    }
  }
  return deepFreeze({ ...parsed, attemptId: parsed.attemptId || parsed.launchToken });
}

export function launchRequestHash(launch) {
  return canonicalHash(launch);
}

export function requireGeneration(record, generation) {
  if (generation !== undefined && generation !== record.generation) {
    throw new HarnessError("attempt_conflict", "generation does not own this attempt");
  }
  if (record.fenced) {
    throw new HarnessError("attempt_conflict", "attempt generation is fenced");
  }
}

function readRecords(file) {
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  return z.record(text, z.unknown()).parse(parsed);
}

function atomicWrite(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `.${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(descriptor, `${JSON.stringify(value)}\n`, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, file);
  const directory = openSync(dirname(file), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

async function fileLock(file, operation) {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 500; attempt++) {
    let acquired = false;
    try {
      mkdirSync(lock);
      acquired = true;
      return await operation();
    } catch (error) {
      if (acquired || error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if (statError.code !== "ENOENT") throw statError;
      }
      await delay(5);
    } finally {
      if (acquired) rmSync(lock, { recursive: true, force: true });
    }
  }
  throw new HarnessError("dispatch_unavailable", "durable launch journal is locked", 503);
}

export function createFileStore(file) {
  let queue = Promise.resolve();
  const transact = operation => {
    const result = queue.then(() => fileLock(file, () => {
      const records = readRecords(file);
      const outcome = operation(records);
      if (outcome.write) atomicWrite(file, records);
      return outcome.value;
    }));
    queue = result.catch(() => {});
    return result;
  };
  return {
    get: token => transact(records => ({ value: records[token] || null, write: false })),
    putIfAbsent: (token, record) => transact(records => {
      if (records[token]) return { value: { record: records[token], created: false }, write: false };
      records[token] = record;
      return { value: { record, created: true }, write: true };
    }),
    update: (token, updater) => transact(records => {
      const current = records[token];
      if (!current) throw new HarnessError("attempt_conflict", "unknown launch token", 404);
      const record = updater(current);
      records[token] = record;
      return { value: record, write: true };
    }),
  };
}

export function createMemoryStore(initial = {}) {
  const records = structuredClone(initial);
  let queue = Promise.resolve();
  const transact = operation => {
    const result = queue.then(() => operation(records));
    queue = result.catch(() => {});
    return result;
  };
  return {
    get: token => transact(current => structuredClone(current[token] || null)),
    putIfAbsent: (token, record) => transact(current => {
      if (current[token]) return { record: structuredClone(current[token]), created: false };
      current[token] = structuredClone(record);
      return { record: structuredClone(record), created: true };
    }),
    update: (token, updater) => transact(current => {
      if (!current[token]) throw new HarnessError("attempt_conflict", "unknown launch token", 404);
      current[token] = updater(structuredClone(current[token]));
      return structuredClone(current[token]);
    }),
    dump: () => transact(current => structuredClone(current)),
  };
}
