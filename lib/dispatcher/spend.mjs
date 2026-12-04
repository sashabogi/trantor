// #14671 (B1): dispatcher spend — the usage register and stop-loss of docs/TDD-dispatcher.md
// §5.4/§5.6 plus the Scrooge one-shot import. Receipts normalize into a per-request, per-window
// register; unknown usage substitutes the request's maximum liability, never zero. Crew USD
// receipts are new work here (slice 2 never had them). Pure except readScroogeLedger.

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dailyWindow } from './accounts.mjs';

export const MICRO_USD = 1_000_000;
const requestKey = (event) => `${event.attemptId}\u0000${event.requestId}`;

// The empty register. Pure folds below rebuild it from the event list, so replay is identical.
export function newRegister() {
  return { events: [], requests: {} };
}

// Ingest one usage event (§5.4). A repeated event ID is a no-op (duplicates counted, never
// applied); an event is stored verbatim and the request register is rebuilt deterministically.
export function ingestEvent(register, event) {
  if (register.events.some((existing) => existing.id === event.id)) {
    return { register, stored: false, duplicate: true };
  }
  return { register: rebuild({ ...register, events: [...register.events, event] }), stored: true, duplicate: false };
}

// Events named by a billed receipt's replacesEventId stop forcing unknown (§5.4: a billed
// receipt is the restored observation for the request it corrects). Their estimates stay in the
// max below — supersedes means never summed with the billing, and a LOWER correction can only
// release liability through reconciliation, so estimates are never dropped on billing.
function supersededIds(events) {
  const superseded = new Set();
  for (const event of events) {
    for (const charge of event.charges || []) {
      if (charge?.confidence === 'billed' && event.replacesEventId) superseded.add(event.replacesEventId);
    }
  }
  return superseded;
}

function applyCharge(state, charge, event, superseded) {
  const windowId = String(charge.windowId);
  const entry = state[windowId] || { unit: charge.unit, deltas: [],
    cumulative: null, billedLatest: null, billedMax: 0, billedSeq: -1, unknown: false, eventIds: [] };
  entry.eventIds.push(event.id);
  const amount = charge.amount == null ? null : Number(charge.amount);
  if (charge.confidence === 'billed') {
    if (event.requestSequence >= entry.billedSeq) { entry.billedLatest = amount; entry.billedSeq = event.requestSequence; }
    if (amount != null) entry.billedMax = Math.max(entry.billedMax, amount);
  } else if (charge.confidence === 'unknown' || amount == null) {
    if (!superseded.has(event.id)) entry.unknown = true;
  } else if (event.measurement === 'cumulative') {
    if (!entry.cumulative || event.requestSequence > entry.cumulative.requestSequence) {
      entry.cumulative = { amount, requestSequence: event.requestSequence };
    }
  } else {
    entry.deltas.push({ amount, requestSequence: event.requestSequence, superseded: superseded.has(event.id) });
  }
  state[windowId] = entry;
  return state;
}

function rebuild(register) {
  const superseded = supersededIds(register.events);
  const byRequest = new Map();
  for (const event of register.events) {
    const key = requestKey(event);
    const entry = byRequest.get(key) || { attemptId: event.attemptId, requestId: event.requestId,
      accountId: event.accountId, generation: event.generation, model: event.model,
      segmentId: event.segmentId, eventIds: [], lastReceivedAtMs: 0, windows: {} };
    entry.eventIds.push(event.id);
    entry.lastReceivedAtMs = Math.max(entry.lastReceivedAtMs, Number(event.receivedAtMs) || 0);
    for (const charge of event.charges || []) {
      if (charge?.accountId != null && entry.accountId !== charge.accountId) entry.accountId = charge.accountId;
      applyCharge(entry.windows, charge, event, superseded);
    }
    byRequest.set(key, entry);
  }
  const requests = {};
  for (const [key, entry] of [...byRequest.entries()].sort((a, b) => compare(a[0], b[0]))) {
    requests[key] = { ...entry, eventIds: [...new Set(entry.eventIds)] };
  }
  return { events: register.events, requests };
}

const compare = (a, b) => Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b)));

// Resolve the register (§5.4). Per request/window: estimate = latest cumulative plus the deltas
// after its sequence; billed and estimates never sum — a higher billed correction raises usage,
// a lower one only records a pending release reconciliation must approve. Unknown substitutes
// the max liability (from the lease); a missing bound is unbounded, never zero.
export function resolveUsage(register, { maxLiabilities = {} } = {}) {
  const requests = {};
  let stopNewCalls = false;
  let unbounded = false;
  for (const [key, entry] of Object.entries(register.requests || {})) {
    const windows = {};
    for (const [windowId, state] of Object.entries(entry.windows)) {
      const cumulativeSeq = state.cumulative ? state.cumulative.requestSequence : -1;
      const estimate = (state.cumulative ? state.cumulative.amount : 0)
        + state.deltas.filter((delta) => delta.requestSequence > cumulativeSeq)
          .reduce((acc, delta) => acc + delta.amount, 0);
      const bound = maxLiabilities[`${key}\u0000${windowId}`];
      if (state.unknown) {
        stopNewCalls = true;
        if (bound == null) {
          unbounded = true;
          windows[windowId] = { unit: state.unit, resolved: null, billed: 0, estimated: 0,
            unknown: null, pendingRelease: 0, unbounded: true, eventIds: state.eventIds };
          continue;
        }
        windows[windowId] = { unit: state.unit, resolved: Number(bound), billed: 0, estimated: 0,
          unknown: Number(bound), pendingRelease: 0, unbounded: false, eventIds: state.eventIds };
        continue;
      }
      const resolved = Math.max(state.billedMax, estimate);
      const pendingRelease = state.billedLatest == null ? 0 : Math.max(0, resolved - state.billedLatest);
      windows[windowId] = { unit: state.unit, resolved, billed: state.billedMax,
        estimated: state.billedMax > estimate ? 0 : estimate, unknown: 0, pendingRelease,
        unbounded: false, eventIds: state.eventIds };
    }
    requests[key] = { attemptId: entry.attemptId, requestId: entry.requestId,
      accountId: entry.accountId, generation: entry.generation, model: entry.model,
      segmentId: entry.segmentId, eventIds: entry.eventIds, lastReceivedAtMs: entry.lastReceivedAtMs,
      windows };
  }
  return { requests, stopNewCalls, unbounded };
}

// The stop-loss evaluation (§5.4/§5.6): for each window S_w is the sum of its request registers
// (billed preferred, estimated conservative, unknown as max liability). Stop if ANY window has
// S_w > ceil(1.5 × E_w) — windows and units are evaluated independently; dollars never sum with
// quota shares and one breach is never averaged away. E_w = 0 with positive usage also stops.
export function stopLoss({ register, estimates = {}, maxLiabilities = {} } = {}) {
  const resolved = resolveUsage(register, { maxLiabilities });
  const sums = {};
  for (const entry of Object.values(resolved.requests)) {
    for (const [windowId, window] of Object.entries(entry.windows)) {
      const estimate = estimates[windowId];
      if (estimate && String(estimate.unit) !== String(window.unit)) {
        sums[windowId] = sums[windowId] || { unit: window.unit, S: 0, E: estimate.estimate,
          billed: 0, estimated: 0, unknown: 0, stop: false, unitMismatch: true, stopNewCalls: false };
        continue;
      }
      const row = sums[windowId] || { unit: window.unit, S: 0, E: estimate ? Number(estimate.estimate) || 0 : null,
        billed: 0, estimated: 0, unknown: 0, stop: false, unitMismatch: false, stopNewCalls: false };
      if (window.resolved != null) {
        row.S += window.resolved;
        row.billed += window.billed;
        row.estimated += window.estimated;
        row.unknown += window.unknown;
      } else row.stopNewCalls = true;
      sums[windowId] = row;
    }
  }
  let stop = false;
  let stopNewCalls = resolved.stopNewCalls || resolved.unbounded;
  const reasons = [];
  for (const [windowId, row] of Object.entries(sums)) {
    if (row.unitMismatch) { reasons.push(`${windowId}:unit_mismatch`); continue; }
    if (row.unknown > 0) row.stopNewCalls = true;
    const bound = row.E == null ? null : Math.ceil((3 * row.E) / 2);
    if (bound != null && row.S > bound) { row.stop = true; stop = true; reasons.push(`${windowId}:over_1_5x`); }
    if (row.E === 0 && row.S > 0) { row.stop = true; stop = true; reasons.push(`${windowId}:usage_without_estimate`); }
    if (row.E == null && row.S > 0) { row.stopNewCalls = true; reasons.push(`${windowId}:no_estimate`); }
    if (row.stopNewCalls) { stopNewCalls = true; reasons.push(`${windowId}:unknown_usage`); }
  }
  return { windows: sums, stop, stopNewCalls, reasons };
}

// H (§5.6): the admission liability is ceil(1.5 × E) plus the adapter's maximum additional
// in-flight call charge for the window. The DISPLAYED estimate stays E.
export function heldLiability(estimate, maxInFlightCharge = 0) {
  return Math.ceil((3 * Number(estimate)) / 2) + (Number(maxInFlightCharge) || 0);
}

// Usage not yet covered by a balance observation's watermark (§5): everything a request
// registered AFTER the watermark event was received. The snapshot's heldLiability is exactly
// this part — covered usage must not be deducted a second time (D17: no double credit).
export function unreflectedUsage(register, { watermarkEventId, maxLiabilities = {} } = {}) {
  const watermark = (register.events || []).find((event) => event.id === watermarkEventId);
  const watermarkAtMs = watermark ? Number(watermark.receivedAtMs) : null;
  const resolved = resolveUsage(register, { maxLiabilities });
  const perWindow = {};
  const requests = [];
  for (const [key, entry] of Object.entries(resolved.requests)) {
    if (watermarkAtMs != null && entry.lastReceivedAtMs <= watermarkAtMs) continue;
    requests.push(key);
    for (const [windowId, window] of Object.entries(entry.windows)) {
      const row = perWindow[windowId] || { unit: window.unit, resolved: 0, unbounded: false };
      if (window.resolved == null) row.unbounded = true;
      else row.resolved += window.resolved;
      perWindow[windowId] = row;
    }
  }
  return { requests, perWindow, watermarkAtMs, hasWatermark: watermarkAtMs != null };
}

// ---- Scrooge one-shot import (§5, D17) --------------------------------------------------------

// Scrooge's ledger identity is the 1-based line number of the append-only calls.jsonl (it prints
// ledger#N); the event ID reuses it so importing receipts — from the ledger reader here or from
// a dispatcher adapter that observed the same call — never double-counts a one-shot.
export function scroogeEventId(lineNo, host = '') {
  return `scrooge:${host ? `${host}:` : ''}${lineNo}`;
}

// One ledger line → one usage event. Only successful priced calls carry cost; failures spend
// nothing. cost_usd is registry-priced (an estimate), native USD, occurrence = the call's ts.
// The charge lands in the provider's UTC daily window so replayed/delayed receipts debit the
// occurrence day's ledger exactly once.
export function scroogeLineToEvent({ line, lineNo, host = '' }) {
  const ts = Number(line?.ts);
  const provider = String(line?.provider || '');
  const model = String(line?.model || '');
  if (!line || line.ok !== true || !Number.isFinite(ts) || !provider || !model) return null;
  const id = scroogeEventId(lineNo, host);
  const costUsd = Number(line.cost_usd);
  const amount = Number.isFinite(costUsd) ? Math.round(costUsd * MICRO_USD) : null;
  const occurredAtMs = Math.round(ts * 1000);
  const date = dailyWindow({ nowMs: occurredAtMs, timeZone: 'UTC' });
  return {
    id, attemptId: `scrooge-one-shot${host ? `:${host}` : ''}`, generation: 1,
    accountId: `scrooge:${provider}`, requestId: id, segmentId: null, replacesEventId: null,
    measurement: 'delta', requestSequence: lineNo, source: 'scrooge',
    occurredAtMs, receivedAtMs: occurredAtMs, model,
    tokensByCategory: { input: Number(line.tokens_in) || 0, output: Number(line.tokens_out) || 0 },
    priceVersion: null, rawCurrency: 'USD',
    rawAmountDecimal: Number.isFinite(costUsd) ? costUsd.toFixed(6) : null, conversionQuoteId: null,
    charges: [{ accountId: `scrooge:${provider}`, windowId: date.id, unit: 'usdMicros',
      amount, confidence: amount == null ? 'unknown' : 'estimated', eventIds: [id] }],
  };
}

// Import ledger lines with event-ID dedupe against previously known ids (dispatcher usage events
// and earlier imports) and within the batch itself. Each receipt appears once, in the period of
// its occurrence ts (D17).
export function importScroogeLines({ lines = [], host = '', knownEventIds = new Set() }) {
  const seen = new Set(knownEventIds);
  const events = [];
  let duplicates = 0;
  let invalid = 0;
  for (let index = 0; index < lines.length; index++) {
    const event = scroogeLineToEvent({ line: lines[index], lineNo: index + 1, host });
    if (!event) { invalid++; continue; }
    if (seen.has(event.id)) { duplicates++; continue; }
    seen.add(event.id);
    events.push(event);
  }
  return { events, duplicates, invalid };
}

// The ledger reader (the one fs touch in this module): ~/.token-scrooge/calls.jsonl, honoring
// SCROOGE_HOME exactly like the engine. Parsed lines keep their 1-based line numbers.
export function readScroogeLedger({ scroogeHome = process.env.SCROOGE_HOME || join(homedir(), '.token-scrooge') } = {}) {
  const path = join(scroogeHome, 'calls.jsonl');
  try {
    const mtimeMs = statSync(path).mtimeMs;
    const text = readFileSync(path, 'utf8');
    const lines = text.split('\n').filter((l) => l.trim() !== '');
    const rows = lines.map((l, i) => {
      try { return { line: JSON.parse(l), lineNo: i + 1 }; } catch { return { line: null, lineNo: i + 1 }; }
    }).filter((row) => row.line);
    return { path, mtimeMs, rows };
  } catch {
    return { path, mtimeMs: null, rows: [] };
  }
}

// ---- crew spend projection (the slice-2 fix) --------------------------------------------------

// Real crew USD receipts for the burn view: scrooge one-shots are persona-less (project only).
// No token-derived dollar estimates are fabricated here — subscription seats have no per-task
// price, so they contribute receipts only when a dispatcher usage event carries them.
export function scroogeReceipts({ lines = [], host = '' } = {}) {
  const receipts = [];
  for (let index = 0; index < lines.length; index++) {
    const event = scroogeLineToEvent({ line: lines[index], lineNo: index + 1, host });
    if (!event || !event.charges[0] || event.charges[0].amount == null) continue;
    receipts.push({ persona: '', project: String(lines[index].project || ''), ts: event.occurredAtMs,
      usdMicros: event.charges[0].amount, confidence: event.charges[0].confidence,
      eventId: event.id });
  }
  return receipts;
}

// Crew spend per trailing span, mirroring burnView's 1h/24h windows. billed and estimated
// receipts sum into spendUsdMicros; unknown receipts are counted, never summed as zero. Totals
// aggregate every receipt; bySeat rows carry persona+project for the route's visibility filter.
export function crewSpend({ receipts = [], nowMs, spans = [['1h', 3600e3], ['24h', 86400e3]] }) {
  const windows = {};
  for (const [name, spanMs] of spans) {
    const sinceMs = nowMs - spanMs;
    const inWindow = receipts.filter((r) => Number(r?.ts) >= sinceMs);
    const bySeat = new Map();
    let billed = 0;
    let estimated = 0;
    let unknownCount = 0;
    for (const receipt of inWindow) {
      const key = `${receipt.persona || ''}\u0000${receipt.project || ''}`;
      const seat = bySeat.get(key) || { persona: receipt.persona || '', project: receipt.project || '',
        spendUsdMicros: 0, calls: 0 };
      seat.calls += 1;
      if (receipt.confidence === 'unknown' || receipt.usdMicros == null) unknownCount++;
      else {
        seat.spendUsdMicros += Number(receipt.usdMicros) || 0;
        if (receipt.confidence === 'billed') billed += Number(receipt.usdMicros) || 0;
        else estimated += Number(receipt.usdMicros) || 0;
      }
      bySeat.set(key, seat);
    }
    windows[name] = { sinceMs, hours: spanMs / 3600e3, spendUsdMicros: billed + estimated,
      billedUsdMicros: billed, estimatedUsdMicros: estimated, unknownCount,
      bySeat: [...bySeat.values()].sort((a, b) => b.spendUsdMicros - a.spendUsdMicros
        || compare(`${a.persona}\u0000${a.project}`, `${b.persona}\u0000${b.project}`)) };
  }
  return { windows };
}
