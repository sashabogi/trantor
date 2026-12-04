import { bindAccounts } from './accounts.mjs';
import { heldLiability } from './spend.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { loadCatalog, lookup } from '../model-catalog.mjs';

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
    resetsAtMs: integerOrNull(resetsAtMs), capacity: unit === 'quotaMillionths' && known ? 1_000_000 : null,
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

function machineEvidence({ rows, seats, nowMs, policy }) {
  const evidence = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = text(row?.machine, 60);
    const observedAtMs = timestamp(row?.ts);
    if (!id || !fresh(observedAtMs, nowMs, policy.machineTtlMs)) continue;
    const activeSeats = (Array.isArray(seats) ? seats : []).filter(seat => seat?.online
      && text(seat.machine, 60).toLowerCase() === id.toLowerCase()).length;
    const cpu = numberOrNull(row.cpuPct);
    const health = {
      cores: integerOrNull(row.cores), cpuPct: cpu != null && cpu >= 0 && cpu <= 100 ? Math.round(cpu) : null,
      memUsed: integerOrNull(row.memUsed), memTotal: integerOrNull(row.memTotal),
      memPressurePct: integerOrNull(row.memPressurePct), swapUsed: integerOrNull(row.swapUsed),
      swapTotal: integerOrNull(row.swapTotal), diskFree: integerOrNull(row.diskFree),
      diskTotal: integerOrNull(row.diskTotal), seatsRunning: activeSeats,
    };
    evidence.push({ kind: 'machine', id, source: 'machine-beat', sourceRef: `machine-beat:${id}:${observedAtMs}`,
      observedAtMs, expiresAtMs: observedAtMs + policy.machineTtlMs,
      record: { id, health: observation({ value: health, observedAtMs, receivedAtMs: nowMs,
        source: 'machine-beat', status: 'ok', sourceRevision: observedAtMs }),
        tools: [], credentialBindings: [], maxSeats: 0, activeSeats, adapterVersions: [] } });
  }
  return evidence;
}

function seatEvidence({ rows, nowMs, policy }) {
  const evidence = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = text(row?.session, 200);
    const machine = text(row?.machine, 60);
    const harness = text(row?.llm, 200);
    const observedAtMs = timestamp(row?.lastSeen);
    if (!id || !machine || !harness || !fresh(observedAtMs, nowMs, policy.machineTtlMs)) continue;
    const lastTurnMs = timestamp(row?.lastTurn?.ts);
    evidence.push({ kind: 'seat', id, source: 'machine-beat', sourceRef: `presence:${id}:${observedAtMs}`,
      observedAtMs, expiresAtMs: observedAtMs + policy.machineTtlMs,
      record: { id, machine, accountId: null, harness, model: text(row.model, 512) || null,
        busy: row.online === true && /^(working|busy)$/i.test(text(row.status, 100)),
        lastBeatMs: observedAtMs, lastTurnMs } });
  }
  return evidence;
}

function modelEnvelope({ provider, model, observedAtMs, expiresAtMs, nowMs, catalog }) {
  const details = model ? lookup(model, catalog) : null;
  const source = `discovery:${provider}`;
  const unknown = (field, value = null) => observation({ value, observedAtMs: null, receivedAtMs: nowMs,
    source, status: 'unknown', reason: `no fresh ${field} observation` });
  return { kind: 'model', id: `model:${provider}:${model || 'unknown'}`, source: 'machine-beat',
    sourceRef: `discovery:${provider}:${model || 'unknown'}:${observedAtMs}`, observedAtMs, expiresAtMs,
    record: { provider, model, accountId: null, catalog: unknown('catalog'),
      entitlement: unknown('entitlement'), invocation: unknown('invocation'), liveUse: null,
      capabilities: details?.found && Array.isArray(details.modalities) ? details.modalities.map(value => text(value, 100)) : [],
      efforts: details?.found && details.effort ? Object.keys(details.effort).sort() : [], breakerId: null } };
}

function modelEvidence({ rows, seats, nowMs, policy, catalog }) {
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
    const model = text(seat?.lastTurn?.model, 512);
    const seatId = text(seat?.session, 200);
    const harness = text(seat?.llm, 200);
    const observedAtMs = timestamp(seat?.lastTurn?.ts);
    if (!model || !seatId || !harness || !fresh(observedAtMs, nowMs, policy.invocationTtlMs)) continue;
    const provider = model.includes('/') ? text(model.split('/')[0], 200) : harness;
    const key = `${provider}\0${model}`;
    const envelope = models.get(key) || modelEnvelope({ provider, model, observedAtMs,
      expiresAtMs: observedAtMs + policy.invocationTtlMs, nowMs, catalog });
    envelope.record.invocation = observation({ value: { model, seatId, harness }, observedAtMs,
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
  return [
    ...balanceEvidence({ snapshots: balances, orgId, nowMs, policy }),
    ...machineEvidence({ rows: machines, seats, nowMs, policy }),
    ...seatEvidence({ rows: seats, nowMs, policy }),
    ...modelEvidence({ rows: discovery, seats, nowMs, policy, catalog }),
  ];
}

export function createEvidenceBridge({ service, orgId, owner, collector, sources,
  clock = Date.now, policy = DEFAULT_POLICY, catalog = loadCatalog() }) {
  if (!service || !orgId || !owner?.pubkey || !collector?.pubkey || !collector?.machine || !sources) {
    throw new TypeError('evidence bridge requires service, orgId, owner, collector and sources');
  }
  let registration = null;
  const register = () => {
    registration ??= service.registerCollector(orgId, { pubkey: collector.pubkey,
      machine: collector.machine, revoked: false }, owner).catch(error => { registration = null; throw error; });
    return registration;
  };
  const revisions = () => service.store.locked(orgId, async client => {
    const rows = (await client.query(`SELECT kind,id,revision FROM dispatcher_evidence WHERE org_id=$1
      ORDER BY kind,id,revision DESC`, [orgId])).rows;
    const latest = new Map();
    for (const row of rows) {
      const key = `${row.kind}\0${row.id}`;
      if (!latest.has(key)) latest.set(key, Number(row.revision));
    }
    return latest;
  });
  async function tick() {
    await register();
    const nowMs = clock();
    const [balances, machines, seats, discovery] = await Promise.all([
      sources.balances(), sources.machines(), sources.seats(), sources.discovery(),
    ]);
    const pending = buildEvidence({ balances, machines, seats, discovery, orgId, nowMs, policy, catalog })
      .filter(envelope => envelope.expiresAtMs > clock());
    let current = await revisions();
    let written = 0;
    for (const envelope of pending) {
      const key = `${envelope.kind}\0${envelope.id}`;
      const write = () => service.registerEvidence(orgId, { ...envelope,
        expectedRevision: current.get(key) || 0 }, owner);
      try {
        await write();
      } catch (error) {
        if (error.code !== 'evidence_stale') throw error;
        current = await revisions();
        await write();
      }
      current.set(key, (current.get(key) || 0) + 1);
      written++;
    }
    return { registered: true, observed: pending.length, written, skipped: pending.length - written };
  }
  return { tick, build: input => buildEvidence({ ...input, orgId, nowMs: clock(), policy, catalog }) };
}
