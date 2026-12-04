// #14671 (B1): dispatcher spend — the per-request/per-window usage register, stop-loss, Scrooge
// one-shot import and crew spend projection (docs/TDD-dispatcher.md §5.4/§5.6; drills D10 and
// D17 in their pure core). Fixtures resolve from import.meta.url; temp ledgers live under
// .agent-bus-out (gitignored).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newRegister, ingestEvent, resolveUsage, stopLoss, heldLiability, unreflectedUsage,
  scroogeEventId, scroogeLineToEvent, importScroogeLines, readScroogeLedger, scroogeReceipts,
  crewSpend } from '../../lib/dispatcher/spend.mjs';
import { UsageEventSchema } from '../../lib/dispatcher/schemas.mjs';

const nowMs = 1796300000000;

const charge = (overrides = {}) => ({ accountId: 'account-1', windowId: 'w-daily',
  unit: 'usdMicros', amount: 100, confidence: 'estimated', eventIds: [], ...overrides });

const event = (id, overrides = {}) => ({ id, attemptId: 'attempt-1', generation: 1,
  accountId: 'account-1', requestId: 'request-1', segmentId: null, replacesEventId: null,
  measurement: 'delta', requestSequence: 1, source: 'fixture', occurredAtMs: nowMs,
  receivedAtMs: nowMs, model: 'fixture-model', tokensByCategory: { input: 10, output: 2 },
  priceVersion: null, rawCurrency: 'USD', rawAmountDecimal: null, conversionQuoteId: null,
  charges: [charge({ eventIds: [id] })], ...overrides });

const fold = (events) => events.reduce((register, e) => ingestEvent(register, e).register, newRegister());

test('deltas accumulate once by event ID; a repeated event ID is a no-op (D10)', () => {
  let register = newRegister();
  const first = ingestEvent(register, event('e1', { charges: [charge({ amount: 100, eventIds: ['e1'] })] }));
  assert.equal(first.stored, true);
  register = first.register;
  const second = ingestEvent(register, event('e2', { charges: [charge({ amount: 50, eventIds: ['e2'] })] }));
  register = second.register;
  assert.equal(second.stored, true);
  const replay = ingestEvent(register, event('e1', { charges: [charge({ amount: 100, eventIds: ['e1'] })] }));
  assert.equal(replay.stored, false);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.register, register);
  const resolved = resolveUsage(replay.register);
  assert.equal(resolved.requests['attempt-1\u0000request-1'].windows['w-daily'].resolved, 150);
});

test('cumulative samples replace lower sequence numbers (D10)', () => {
  const register = fold([
    event('c1', { measurement: 'cumulative', requestSequence: 2, charges: [charge({ amount: 500, eventIds: ['c1'] })] }),
    event('c2', { measurement: 'cumulative', requestSequence: 3, charges: [charge({ amount: 800, eventIds: ['c2'] })] }),
    event('c3', { measurement: 'cumulative', requestSequence: 1, charges: [charge({ amount: 100, eventIds: ['c3'] })] }),
  ]);
  assert.equal(resolveUsage(register).requests['attempt-1\u0000request-1'].windows['w-daily'].resolved, 800);
});

test('deltas after the latest cumulative add on top of it (D10)', () => {
  const register = fold([
    event('d1', { requestSequence: 1, charges: [charge({ amount: 100, eventIds: ['d1'] })] }),
    event('c1', { measurement: 'cumulative', requestSequence: 2, charges: [charge({ amount: 500, eventIds: ['c1'] })] }),
    event('d2', { requestSequence: 4, charges: [charge({ amount: 100, eventIds: ['d2'] })] }),
  ]);
  assert.equal(resolveUsage(register).requests['attempt-1\u0000request-1'].windows['w-daily'].resolved, 600);
});

test('a billed receipt supersedes the estimate it names — never summed (D10)', () => {
  const register = fold([
    event('e1', { charges: [charge({ amount: 500, eventIds: ['e1'] })] }),
    event('b1', { charges: [charge({ amount: 600, confidence: 'billed', eventIds: ['b1'] })], replacesEventId: 'e1' }),
  ]);
  const resolved = resolveUsage(register).requests['attempt-1\u0000request-1'].windows['w-daily'];
  assert.equal(resolved.resolved, 600);
  assert.equal(resolved.billed, 600);
});

test('a higher billed correction increases usage; a lower one only records a pending release (D10)', () => {
  const lower = fold([
    event('e1', { charges: [charge({ amount: 500, eventIds: ['e1'] })] }),
    event('b1', { charges: [charge({ amount: 300, confidence: 'billed', eventIds: ['b1'] })], replacesEventId: 'e1' }),
  ]);
  const lowerWindow = resolveUsage(lower).requests['attempt-1\u0000request-1'].windows['w-daily'];
  assert.equal(lowerWindow.resolved, 500);
  assert.equal(lowerWindow.pendingRelease, 200);
  const raised = fold([
    event('b1', { charges: [charge({ amount: 300, confidence: 'billed', eventIds: ['b1'] })] }),
    event('b2', { requestSequence: 2, charges: [charge({ amount: 700, confidence: 'billed', eventIds: ['b2'] })], replacesEventId: 'b1' }),
  ]);
  assert.equal(resolveUsage(raised).requests['attempt-1\u0000request-1'].windows['w-daily'].resolved, 700);
});

test('unknown usage substitutes the max liability, never zero, and stops new calls (D10)', () => {
  const register = fold([
    event('u1', { charges: [charge({ amount: null, confidence: 'unknown', eventIds: ['u1'] })] }),
  ]);
  const key = 'attempt-1\u0000request-1';
  const bounded = resolveUsage(register, { maxLiabilities: { [`${key}\u0000w-daily`]: 900 } });
  assert.equal(bounded.requests[key].windows['w-daily'].resolved, 900);
  assert.equal(bounded.requests[key].windows['w-daily'].unknown, 900);
  assert.equal(bounded.stopNewCalls, true);
  const unbounded = resolveUsage(register);
  assert.equal(unbounded.requests[key].windows['w-daily'].resolved, null);
  assert.equal(unbounded.unbounded, true);
});

test('windows sum independently; dollars never sum with quota shares (D10)', () => {
  const register = fold([
    event('e1', { charges: [charge({ amount: 100, eventIds: ['e1'] })] }),
    event('e2', { requestId: 'request-2', charges: [charge({ amount: 250, eventIds: ['e2'] })] }),
    event('e3', { requestId: 'request-3', charges: [charge({ windowId: 'w-quota', unit: 'quotaMillionths', amount: 400, eventIds: ['e3'] })] }),
  ]);
  const loss = stopLoss({ register, estimates: {
    'w-daily': { unit: 'usdMicros', estimate: 200 },
    'w-quota': { unit: 'quotaMillionths', estimate: 500 },
  } });
  assert.equal(loss.windows['w-daily'].S, 350);
  assert.equal(loss.windows['w-quota'].S, 400);
  assert.equal(loss.stop, true);
  assert.equal(loss.reasons.includes('w-daily:over_1_5x'), true);
  assert.equal(loss.reasons.includes('w-quota:over_1_5x'), false);
  const mismatch = stopLoss({ register, estimates: {
    'w-daily': { unit: 'usdMicros', estimate: 300 },
    'w-quota': { unit: 'usdMicros', estimate: 500 },
  } });
  assert.equal(mismatch.windows['w-quota'].unitMismatch, true);
  assert.equal(mismatch.reasons.includes('w-quota:unit_mismatch'), true);
});

test('E_w = 0 with positive usage also stops; estimated spend is labelled (D10)', () => {
  const register = fold([event('e1', { charges: [charge({ amount: 10, eventIds: ['e1'] })] })]);
  const loss = stopLoss({ register, estimates: { 'w-daily': { unit: 'usdMicros', estimate: 0 } } });
  assert.equal(loss.stop, true);
  assert.equal(loss.reasons.includes('w-daily:usage_without_estimate'), true);
  assert.equal(loss.windows['w-daily'].estimated, 10);
  assert.equal(loss.windows['w-daily'].billed, 0);
});

test('H = ceil(1.5 × E) plus the max in-flight charge (§5.6)', () => {
  assert.equal(heldLiability(1000, 200), 1700);
  assert.equal(heldLiability(1001, 0), 1502);
  assert.equal(heldLiability(0, 50), 50);
});

test('the watermark cut deducts only usage the observation does not cover (D17)', () => {
  const register = fold([
    event('e1', { receivedAtMs: nowMs - 3000, charges: [charge({ amount: 100, eventIds: ['e1'] })] }),
    event('e2', { requestId: 'request-2', receivedAtMs: nowMs - 2000, charges: [charge({ amount: 250, eventIds: ['e2'] })] }),
    event('e3', { requestId: 'request-3', receivedAtMs: nowMs - 1000, charges: [charge({ amount: 400, eventIds: ['e3'] })] }),
  ]);
  const covered = unreflectedUsage(register, { watermarkEventId: 'e2' });
  assert.deepEqual(covered.requests.sort(), ['attempt-1\u0000request-3']);
  assert.equal(covered.perWindow['w-daily'].resolved, 400);
  const none = unreflectedUsage(register, { watermarkEventId: 'e3' });
  assert.deepEqual(none.requests, []);
  assert.equal(none.perWindow['w-daily'], undefined);
  const all = unreflectedUsage(register, {});
  assert.equal(all.hasWatermark, false);
  assert.equal(all.perWindow['w-daily'].resolved, 750);
});

const ledgerLine = (overrides = {}) => ({ ts: 1796290000, provider: 'deepseek',
  model: 'deepseek-v4-pro', task: 'code', project: 'trantor', cwd: '/tmp',
  tokens_in: 1000, tokens_out: 200, cost_usd: 0.00123, duration_ms: 5000, ok: true, ...overrides });

test('scrooge ledger identity is the 1-based line number; events stay schema-clean (D17)', () => {
  assert.equal(scroogeEventId(12), 'scrooge:12');
  assert.equal(scroogeEventId(12, 'netcup'), 'scrooge:netcup:12');
  const line = ledgerLine();
  const imported = scroogeLineToEvent({ line, lineNo: 12 });
  assert.equal(imported.id, 'scrooge:12');
  assert.equal(imported.occurredAtMs, 1796290000000);
  assert.equal(imported.charges[0].amount, 1230);
  assert.equal(imported.charges[0].confidence, 'estimated');
  assert.equal(imported.charges[0].windowId, 'daily:UTC:2026-12-03');
  assert.equal(imported.rawCurrency, 'USD');
  assert.deepEqual(UsageEventSchema.parse(imported), imported);
  assert.equal(scroogeLineToEvent({ line: ledgerLine({ ok: false }), lineNo: 13 }), null);
  assert.equal(scroogeLineToEvent({ line: ledgerLine({ ts: 'x' }), lineNo: 14 }), null);
});

test('importing the same scrooge event twice counts it once, in its occurrence period (D17)', () => {
  const lines = [ledgerLine(), ledgerLine({ ts: 1796305000, cost_usd: 0.002 }), ledgerLine({ ok: false })];
  const first = importScroogeLines({ lines });
  assert.equal(first.events.length, 2);
  assert.equal(first.invalid, 1);
  assert.equal(first.events[1].charges[0].windowId, 'daily:UTC:2026-12-03');
  const replay = importScroogeLines({ lines, knownEventIds: new Set(first.events.map((e) => e.id)) });
  assert.equal(replay.events.length, 0);
  assert.equal(replay.duplicates, 2);
  const register = fold([...first.events, ...replay.events]);
  const resolved = resolveUsage(register);
  const daily = Object.values(resolved.requests).flatMap((r) => Object.values(r.windows));
  assert.equal(daily.reduce((acc, w) => acc + w.resolved, 0), 3230);
});

test('readScroogeLedger reads calls.jsonl with line numbers, honoring a custom home', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const dir = mkdtempSync(join(root, '.agent-bus-out', 'spend-ledger-'));
  mkdirSync(join(dir, '.token-scrooge'), { recursive: true });
  const path = join(dir, '.token-scrooge', 'calls.jsonl');
  writeFileSync(path, `${JSON.stringify(ledgerLine())}\n${JSON.stringify(ledgerLine({ ok: false }))}\nnot-json\n`);
  const ledger = readScroogeLedger({ scroogeHome: join(dir, '.token-scrooge') });
  assert.equal(ledger.rows.length, 2);
  assert.deepEqual(ledger.rows.map((r) => r.lineNo), [1, 2]);
  assert.equal(ledger.rows[0].line.cost_usd, 0.00123);
  assert.ok(ledger.mtimeMs > 0);
  const empty = readScroogeLedger({ scroogeHome: join(dir, 'missing') });
  assert.deepEqual(empty, { path: join(dir, 'missing', 'calls.jsonl'), mtimeMs: null, rows: [] });
});

test('crew spend: billed and estimated sum, unknown counts and never sums as zero (slice 2)', () => {
  const receipts = [
    { persona: '', project: 'trantor', ts: nowMs - 600e3, usdMicros: 1000, confidence: 'billed' },
    { persona: 'glm-5', project: 'trantor', ts: nowMs - 7200e3, usdMicros: 500, confidence: 'estimated' },
    { persona: 'glm-5', project: 'trantor', ts: nowMs - 7200e3, usdMicros: 900, confidence: 'unknown' },
    { persona: 'kimi-9', project: 'other', ts: nowMs - 5000e3, usdMicros: 700, confidence: 'estimated' },
  ];
  const spend = crewSpend({ receipts, nowMs });
  assert.equal(spend.windows['1h'].spendUsdMicros, 1000);
  assert.equal(spend.windows['1h'].unknownCount, 0);
  assert.equal(spend.windows['24h'].spendUsdMicros, 2200);
  assert.equal(spend.windows['24h'].billedUsdMicros, 1000);
  assert.equal(spend.windows['24h'].estimatedUsdMicros, 1200);
  assert.equal(spend.windows['24h'].unknownCount, 1);
  const seat = spend.windows['24h'].bySeat.find((s) => s.persona === 'glm-5');
  assert.equal(seat.spendUsdMicros, 500);
  assert.equal(seat.calls, 2);
  assert.equal(spend.windows['1h'].bySeat.length, 1);
});

test('scroogeReceipts project ledger lines into spend receipts (slice 2)', () => {
  const receipts = scroogeReceipts({ lines: [ledgerLine(), ledgerLine({ project: 'cerebral', ok: false })] });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].persona, '');
  assert.equal(receipts[0].project, 'trantor');
  assert.equal(receipts[0].usdMicros, 1230);
  assert.equal(receipts[0].confidence, 'estimated');
});
