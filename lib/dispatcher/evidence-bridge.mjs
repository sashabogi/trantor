import { measureSync } from '../hub-diagnostics.mjs';
import { z } from 'zod';
import { bindAccounts, resolveSeatAccount } from './accounts.mjs';
import { canonicalHash } from './snapshot.mjs';
import { heldLiability } from './spend.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { loadCatalog, lookup } from '../model-catalog.mjs';
import { balanceResetMs } from './balance-time.mjs';

const text = (value, max = 8192) => String(value ?? '').slice(0, max);
const numberOrNull = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const integerOrNull = value => {
  const number = numberOrNull(value);
  return number == null || number < 0 ? null : Math.round(number);
};
const timestamp = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const fresh = (observedAtMs, nowMs, ttlMs) => observedAtMs != null && observedAtMs <= nowMs && observedAtMs + ttlMs > nowMs;
const sourceName = value => text(value || 'unknown', 200);

function observation({ value = null, observedAtMs = null, receivedAtMs, source, status = 'unknown', reason = null, sourceRevision = null }) {
  return { value, observedAtMs, receivedAtMs, source: sourceName(source), status,
    reason: reason == null ? null : text(reason, 500), sourceRevision: sourceRevision == null ? null : text(sourceRevision, 200) };
}

function windowRecord({ accountId, id, kind, unit, value, observedAtMs, receivedAtMs, source, sourceRevision, resetsAtMs = null, reason = null }) {
  const known = value != null;
  return {
    id: text(id), accountId, kind, unit, startsAtMs: null,
    resetsAtMs: balanceResetMs(resetsAtMs, observedAtMs), capacity: unit === 'quotaMillionths' && known ? 1_000_000 : null,
    remaining: observation({ value, observedAtMs, receivedAtMs, source, sourceRevision,
      status: known ? 'ok' : 'unknown', reason }),
    accountedThroughEvent: null, reserve: 0, heldLiability: heldLiability(0), dailyTimeZone: null,
  };
}

function entryWindows({ accountId, entry, snapshot, nowMs }) {
  const observedAtMs = timestamp(snapshot.ts);
  const receivedAtMs = nowMs;
  const source = `balances:${text(snapshot.machine || 'legacy', 60)}`;
  const sourceRevision = text(snapshot.ts, 200);
  const windows = [];
  if (entry.kind === 'prepaid') {
    const amount = numberOrNull(entry.remaining);
    const supported = entry.currency === 'USD' && !entry.unlimited;
    windows.push(windowRecord({ accountId, id: 'prepaid:USD', kind: 'prepaid', unit: 'usdMicros',
      value: supported && amount != null && amount >= 0 ? Math.round(amount * 1_000_000) : null,
      observedAtMs, receivedAtMs, source, sourceRevision,
      reason: supported ? entry.error || null : 'only observed USD prepaid balances have a canonical microdollar unit' }));
  }
  if (entry.kind === 'quota') {
    const percentage = numberOrNull(entry.remainingPct);
    windows.push(windowRecord({ accountId, id: 'quota:default', kind: 'quota', unit: 'quotaMillionths',
      value: percentage != null && percentage >= 0 && percentage <= 100 ? Math.round(percentage * 10_000) : null,
      observedAtMs, receivedAtMs, source, sourceRevision, resetsAtMs: entry.resetTime,
      reason: entry.error || entry.detail || null }));
  }
  if (entry.kind === 'windows') {
    for (const row of Array.isArray(entry.windows) ? entry.windows : []) {
      const name = text(row?.name, 200);
      if (!name) continue;
      const used = numberOrNull(row.usedPct);
      windows.push(windowRecord({ accountId, id: `quota:${name}`, kind: 'quota', unit: 'quotaMillionths',
        value: used != null && used >= 0 && used <= 100 ? Math.round((100 - used) * 10_000) : null,
        observedAtMs, receivedAtMs, source, sourceRevision, resetsAtMs: row.resetsAt,
        reason: row.locked ? text(row.locked, 500) : null }));
    }
  }
  return windows;
}

function balanceEvidence({ snapshots, orgId, nowMs, policy }) {
  const freshRows = [];
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const observedAtMs = timestamp(snapshot?.ts);
    if (!fresh(observedAtMs, nowMs, policy.balanceTtlMs)) continue;
    for (const entry of Array.isArray(snapshot.entries) ? snapshot.entries : []) {
      const provider = text(entry?.provider, 200);
      if (!provider) continue;
      freshRows.push({ snapshot, entry, provider, observedAtMs });
    }
  }
  const bindings = freshRows.map(({ snapshot, entry, provider, observedAtMs }) => ({
    provider, machine: text(snapshot.machine || 'legacy', 60), subject: entry.subject ?? entry.billingSubject ?? null,
    bindingRevision: text(observedAtMs, 200),
  }));
  const bound = bindAccounts({ org: orgId, bindings });
  const evidence = [];
  for (const account of [...bound.accounts, ...bound.unmapped]) {
    const matching = freshRows.filter(({ entry, provider }) => provider === account.provider
      && (account.status !== 'verified' || (entry.subject ?? entry.billingSubject) === account.subject));
    const observedAtMs = Math.max(...matching.map(row => row.observedAtMs));
    const windows = account.status === 'verified' ? matching.flatMap(({ entry, snapshot }) =>
      entryWindows({ accountId: account.id, entry, snapshot, nowMs })) : [];
    windows.sort((a, b) => a.id.localeCompare(b.id));
    const record = { id: account.id, provider: account.provider, bindingRevision: account.bindingRevision,
      status: account.status, orchestratorCount: 0, windows };
    evidence.push({ kind: 'account', id: account.id, source: 'balances',
      sourceRef: `balances:${account.provider}:${observedAtMs}`, observedAtMs,
      expiresAtMs: observedAtMs + policy.balanceTtlMs, record });
    for (const window of windows) {
      evidence.push({ kind: 'ledger', id: `${account.id}:${window.id}`, source: 'balances',
        sourceRef: `balances:${account.id}:${window.id}:${observedAtMs}`, observedAtMs,
        expiresAtMs: observedAtMs + policy.balanceTtlMs,
        record: { accountId: account.id, windowId: window.id, unit: window.unit,
          availableBeforeReserve: null, externalHold: 0, reflection: [], evidenceId: account.id } });
    }
  }
  return evidence;
}

function presenceMachines({ rows, seats }) {
  const display = new Map();
  const learn = value => {
    const name = text(value, 60).trim();
    if (!name) return;
    const key = name.toLowerCase();
    const current = display.get(key);
    if (current == null || (current === current.toLowerCase() && name !== name.toLowerCase())) display.set(key, name);
  };
  for (const row of Array.isArray(rows) ? rows : []) learn(row?.machine);
  for (const seat of Array.isArray(seats) ? seats : []) learn(seat?.machine);
  for (const seat of Array.isArray(seats) ? seats : []) {
    if (text(seat?.machine, 60).trim()) continue;
    const session = text(seat?.session, 200);
    const host = session.includes(':') ? session.slice(0, session.indexOf(':')) : '';
    if (display.has(host.toLowerCase())) learn(host);
  }
  return (Array.isArray(seats) ? seats : []).map(seat => {
    const label = text(seat?.machine, 60).trim();
    if (label) return { ...seat, machine: display.get(label.toLowerCase()) || label };
    const session = text(seat?.session, 200);
    const host = session.includes(':') ? session.slice(0, session.indexOf(':')) : '';
    const machine = display.get(host.toLowerCase()) || '';
    return machine ? { ...seat, machine } : seat;
  });
}

function activeSeats(seats, id) {
  return seats.filter(seat => seat?.online && text(seat.machine, 60).toLowerCase() === id.toLowerCase()).length;
}

const AdapterVersionSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/);
function reportedAdapters(seats, machine, nowMs, policy) {
  return [...new Set(seats.filter(seat => seat.kind === 'agent' && seat.online === true
    && text(seat.machine, 60).toLowerCase() === machine.toLowerCase()
    && fresh(timestamp(seat.lastSeen), nowMs, policy.machineTtlMs))
    .flatMap(seat => {
      const version = AdapterVersionSchema.safeParse(seat.adapterVersion);
      return version.success ? [version.data] : [];
    }))].sort();
}

function machineEvidence({ rows, seats, boundSeats, nowMs, policy }) {
  const evidence = [];
  const emitted = new Set();
  const credentials = machine => [...new Set(boundSeats.filter(({ record: seat }) => seat.machine === machine
    && seat.accountId !== null && seats.some(row => row.session === seat.id && row.online === true))
    .map(({ record: seat }) => seat.accountId))].sort();
  for (const row of Array.isArray(rows) ? rows : []) {
    const reportedId = text(row?.machine, 60);
    const id = seats.find(seat => text(seat.machine, 60).toLowerCase() === reportedId.toLowerCase())?.machine || reportedId;
    const observedAtMs = timestamp(row?.ts);
    if (!id || !fresh(observedAtMs, nowMs, policy.machineTtlMs)) continue;
    const key = id.toLowerCase();
    if (emitted.has(key)) continue;
    emitted.add(key);
    const seatCount = activeSeats(seats, id);
    const cpu = numberOrNull(row.cpuPct);
    const health = {
      cores: integerOrNull(row.cores), cpuPct: cpu != null && cpu >= 0 && cpu <= 100 ? Math.round(cpu) : null,
      memUsed: integerOrNull(row.memUsed), memTotal: integerOrNull(row.memTotal),
      memPressurePct: integerOrNull(row.memPressurePct), swapUsed: integerOrNull(row.swapUsed),
      swapTotal: integerOrNull(row.swapTotal), diskFree: integerOrNull(row.diskFree),
      diskTotal: integerOrNull(row.diskTotal), seatsRunning: seatCount,
    };
    evidence.push({ kind: 'machine', id, source: 'machine-beats', sourceRef: `machine-beats:${id}:${observedAtMs}`,
      observedAtMs, expiresAtMs: observedAtMs + policy.machineTtlMs,
      record: { id, health: observation({ value: health, observedAtMs, receivedAtMs: nowMs,
        source: 'machine-beats', status: 'ok', sourceRevision: observedAtMs }),
        tools: [], credentialBindings: credentials(id), maxSeats: policy.machineLimits.maxSeatsByMachine?.[id] ?? 0,
        activeSeats: seatCount, adapterVersions: reportedAdapters(seats, id, nowMs, policy) } });
  }
  for (const seat of seats) {
    const id = text(seat?.machine, 60);
    const observedAtMs = timestamp(seat?.lastSeen);
    const key = id.toLowerCase();
    if (!id || emitted.has(key) || !fresh(observedAtMs, nowMs, policy.machineTtlMs)) continue;
    emitted.add(key);
    const seatCount = activeSeats(seats, id);
    evidence.push({ kind: 'machine', id, source: 'machine-beats', sourceRef: `presence:${id}:${observedAtMs}`,
      observedAtMs, expiresAtMs: observedAtMs + policy.machineTtlMs,
      record: { id, health: observation({ value: null, observedAtMs, receivedAtMs: nowMs,
        source: 'presence', status: 'unknown', reason: 'no fresh machine health beat', sourceRevision: observedAtMs }),
        tools: [], credentialBindings: credentials(id), maxSeats: policy.machineLimits.maxSeatsByMachine?.[id] ?? 0,
        activeSeats: seatCount, adapterVersions: reportedAdapters(seats, id, nowMs, policy) } });
  }
  return evidence;
}

function seatEvidence({ rows, balances, orgId, nowMs, policy }) {
  const bindings = balances.filter(snapshot => fresh(timestamp(snapshot?.ts), nowMs, policy.balanceTtlMs))
    .flatMap(snapshot => (Array.isArray(snapshot.entries) ? snapshot.entries : []).map(entry => ({
      provider: entry?.provider, subject: entry?.subject ?? entry?.billingSubject,
      machine: snapshot.machine, bindingRevision: String(snapshot.ts),
    })));
  const { accounts } = bindAccounts({ org: orgId, bindings });
  const evidence = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.kind !== 'agent') continue;
    const id = text(row?.session, 200);
    const machine = text(row?.machine, 60);
    const agent = text(row?.llm, 200);
    const observedAtMs = timestamp(row?.lastSeen);
    if (!id || !machine || !agent || !fresh(observedAtMs, nowMs, policy.machineTtlMs)) continue;
    const lastTurnMs = timestamp(row?.lastTurn?.ts);
    const binding = resolveSeatAccount({ identity: row.accountIdentity, accounts });
    const record = { id, machine, accountId: binding.accountId, accountBindingReason: binding.reason,
      harness: 'crew', agent, model: text(row.model, 512) || null,
      busy: row.online === true && /^(working|busy)$/i.test(text(row.status, 100)),
      lastBeatMs: observedAtMs, lastTurnMs };
    if (row.project) record.project = text(row.project, 200);
    evidence.push({ kind: 'seat', id, source: 'presence', sourceRef: `presence:${id}:${observedAtMs}`,
      observedAtMs, expiresAtMs: observedAtMs + policy.machineTtlMs,
      record });
  }
  return evidence;
}

function modelEnvelope({ provider, model, observedAtMs, expiresAtMs, nowMs, catalog }) {
  const details = model ? lookup(model, catalog) : null;
  const source = `discovery:${provider}`;
  const unknown = (field, value = null) => observation({ value, observedAtMs: null, receivedAtMs: nowMs,
    source, status: 'unknown', reason: `no fresh ${field} observation` });
  return { kind: 'model', id: `model:${provider}:${model || 'unknown'}`, source: 'discovery-catalog',
    sourceRef: `discovery:${provider}:${model || 'unknown'}:${observedAtMs}`, observedAtMs, expiresAtMs,
    record: { provider, model, accountId: null, catalog: unknown('catalog'),
      entitlement: unknown('entitlement'), invocation: unknown('invocation'), liveUse: null,
      capabilities: details?.found && Array.isArray(details.modalities) ? details.modalities.map(value => text(value, 100)) : [],
      efforts: details?.found && details.effort ? Object.keys(details.effort).sort() : [], breakerId: null } };
}

function modelEvidence({ rows, seats, boundSeats, accounts, nowMs, policy, catalog }) {
  const models = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const provider = text(row?.provider, 200);
    if (!provider) continue;
    for (const item of Array.isArray(row.models) ? row.models : []) {
      const observedAtMs = timestamp(Date.parse(item?.checkedAt));
      const model = item?.id == null ? null : text(item.id, 512) || null;
      if (!fresh(observedAtMs, nowMs, policy.discoveryTtlMs)) continue;
      const key = `${provider}\0${model || ''}`;
      const envelope = modelEnvelope({ provider, model, observedAtMs,
        expiresAtMs: observedAtMs + policy.discoveryTtlMs, nowMs, catalog });
      const known = ['listed', 'entitled', 'callable'].includes(item.state);
      envelope.record.catalog = observation({ value: known ? true : null, observedAtMs, receivedAtMs: nowMs,
        source: item.source, status: known ? 'ok' : 'unknown', reason: item.reason, sourceRevision: item.checkedAt });
      if (['entitled', 'callable'].includes(item.state)) {
        envelope.record.entitlement = observation({ value: true, observedAtMs, receivedAtMs: nowMs,
          source: item.source, status: 'ok', reason: item.reason, sourceRevision: item.checkedAt });
      }
      models.set(key, envelope);
    }
  }
  for (const seat of Array.isArray(seats) ? seats : []) {
    if (seat?.kind !== 'agent') continue;
    const model = text(seat?.lastTurn?.model, 512);
    const seatId = text(seat?.session, 200);
    const agent = text(seat?.llm, 200);
    const observedAtMs = timestamp(seat?.lastTurn?.ts);
    if (!model || !seatId || !agent || !fresh(observedAtMs, nowMs, policy.invocationTtlMs)) continue;
    const bound = boundSeats.find(row => row.id === seatId)?.record;
    const account = accounts.find(row => row.kind === 'account' && row.id === bound?.accountId)?.record;
    if (account?.status !== 'verified') continue;
    const provider = account.provider;
    const key = `${provider}\0${model}\0${account.id}`;
    if (models.get(key)?.record.invocation.observedAtMs >= observedAtMs) continue;
    const envelope = models.get(key) || modelEnvelope({ provider, model, observedAtMs,
      expiresAtMs: observedAtMs + policy.invocationTtlMs, nowMs, catalog });
    envelope.id = `invocation:${account.id}:${model}`;
    envelope.record.accountId = account.id;
    envelope.record.invocation = observation({ value: { model, seatId, harness: 'crew' }, observedAtMs,
      receivedAtMs: nowMs, source: 'presence:last-turn', status: 'ok', sourceRevision: observedAtMs });
    envelope.observedAtMs = Math.max(envelope.observedAtMs, observedAtMs);
    envelope.expiresAtMs = Math.max(envelope.expiresAtMs, observedAtMs + policy.invocationTtlMs);
    envelope.sourceRef = `presence:${seatId}:${observedAtMs}`;
    models.set(key, envelope);
  }
  return [...models.values()];
}

export function buildEvidence({ balances = [], machines = [], seats = [], discovery = [], orgId, nowMs,
  policy = DEFAULT_POLICY, catalog = loadCatalog() }) {
  const presentSeats = presenceMachines({ rows: machines, seats });
  const accounts = balanceEvidence({ snapshots: balances, orgId, nowMs, policy });
  const boundSeats = seatEvidence({ rows: presentSeats, balances, orgId, nowMs, policy });
  const defaults = [];
  for (const { record: seat } of boundSeats) {
    const turn = presentSeats.find(row => row.session === seat.id)?.lastTurn;
    const account = accounts.find(row => row.kind === 'account' && row.id === seat.accountId)?.record;
    if (seat.model !== null || account?.status !== 'verified'
      || !fresh(timestamp(turn?.ts), nowMs, policy.invocationTtlMs)) continue;
    const envelope = modelEnvelope({ provider: account.provider, model: null, observedAtMs: turn.ts,
      expiresAtMs: turn.ts + policy.invocationTtlMs, nowMs, catalog });
    envelope.id = `default:${seat.id}`;
    envelope.sourceRef = `presence:${seat.id}:${turn.ts}`;
    envelope.record.accountId = account.id;
    envelope.record.liveUse = { seatId: seat.id, harness: seat.harness };
    if (turn.attemptId) envelope.record.liveUse.attemptId = text(turn.attemptId);
    envelope.record.efforts = [!turn.effort || turn.effort === 'unknown' ? 'default' : turn.effort];
    defaults.push(envelope);
  }
  return [
    ...accounts,
    ...machineEvidence({ rows: machines, seats: presentSeats, boundSeats, nowMs, policy }),
    ...boundSeats,
    ...modelEvidence({ rows: discovery, seats: presentSeats, boundSeats, accounts, nowMs, policy, catalog }),
    ...defaults,
  ];
}

const bridgeStates = new WeakMap();

function bridgeState(service, orgId, grantId) {
  if (!bridgeStates.has(service)) bridgeStates.set(service, new Map());
  const states = bridgeStates.get(service);
  const key = JSON.stringify([orgId, grantId]);
  if (!states.has(key)) states.set(key, { accepted: new Map(), failures: new Set() });
  return states.get(key);
}

function contentHash(envelope) {
  const record = structuredClone(envelope.record);
  const observations = envelope.kind === 'account' ? record.windows.map(window => window.remaining)
    : envelope.kind === 'machine' ? [record.health]
      : envelope.kind === 'model' ? [record.catalog, record.entitlement, record.invocation] : [];
  for (const item of observations) delete item.receivedAtMs;
  return canonicalHash({ source: envelope.source, sourceRef: envelope.sourceRef, record });
}

export function createEvidenceBridge({ service, orgId, grant: grantId, sources,
  clock = Date.now, policy = DEFAULT_POLICY, diagnostics, catalog = loadCatalog(), log = console.warn }) {
  if (!service || !orgId || !grantId || !sources) {
    throw new TypeError('evidence bridge requires service, orgId, grant and sources');
  }
  const state = bridgeState(service, orgId, grantId);
  async function tick() {
    const nowMs = clock();
    const [balances, machines, seats, discovery] = await Promise.all([
      sources.balances(), sources.machines(), sources.seats(), sources.discovery(),
    ]);
    const pending = measureSync(diagnostics, "dispatcher.evidence.build", () =>
      buildEvidence({ balances, machines, seats, discovery, orgId, nowMs, policy, catalog })
        .filter(envelope => envelope.expiresAtMs > clock()));
    let written = 0;
    let rejected = 0;
    const keys = new Set(pending.map(envelope => JSON.stringify([envelope.kind, envelope.id])));
    for (const key of state.accepted.keys()) if (!keys.has(key)) state.accepted.delete(key);
    for (const key of state.failures) if (!keys.has(key)) state.failures.delete(key);
    const entries = measureSync(diagnostics, "dispatcher.evidence.compare", () => pending.map(envelope => {
      const key = JSON.stringify([envelope.kind, envelope.id]);
      const sourceTime = envelope.observedAtMs;
      const hash = contentHash(envelope);
      const previous = state.accepted.get(key);
      let unchanged = false;
      if (previous && sourceTime >= previous.sourceTime && sourceTime <= previous.observedAtMs) {
        unchanged = hash === previous.hash;
        envelope.observedAtMs = unchanged ? previous.observedAtMs : nowMs;
      }
      return { envelope, key, sourceTime, hash, unchanged,
        retryObservedAtMs: !previous && envelope.observedAtMs < nowMs ? nowMs : undefined };
    }));
    // An unchanged envelope can only replay; sending it held the admission lock for ~5 queries apiece (#15698).
    const changed = entries.filter(entry => !entry.unchanged);
    const outcomes = await service.registerEvidenceBatch(orgId,
      changed.map(({ envelope, retryObservedAtMs }) => ({ envelope, retryObservedAtMs })), { grant: grantId });
    for (const [index, entry] of changed.entries()) {
      const { envelope, key, sourceTime, hash } = entry;
      const { result, error, observedAtMs } = outcomes[index];
      if (!error) {
        envelope.observedAtMs = observedAtMs;
        state.accepted.set(key, { sourceTime, hash, observedAtMs: envelope.observedAtMs });
        state.failures.delete(key);
        if (!result.replayed) written++;
      } else {
        rejected++;
        if (!state.failures.has(key)) {
          state.failures.add(key);
          log(`[trantor] evidence bridge rejected ${envelope.kind}:${envelope.id}: ${error.code || error.message}`);
        }
      }
    }
    return { observed: pending.length, written, skipped: pending.length - written - rejected, rejected };
  }
  return { tick, build: input => buildEvidence({ ...input, orgId, nowMs: clock(), policy, catalog }) };
}
