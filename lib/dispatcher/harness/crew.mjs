import { z } from "zod";
import { ADAPTER_SCHEMA_VERSION, CREW_ADAPTER_VERSION, HarnessError, createFileStore,
  launchRequestHash, normalizeLaunch, requireGeneration } from "./contract.mjs";

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const TokenSchema = z.object({ launchToken: text, generation: z.number().int().positive().optional() });
const ForwardSchema = z.strictObject({
  launchToken: text, generation: z.number().int().positive(), requestId: text,
  accountId: text.optional(), windowId: text.optional(),
  estimateMicros: integer.default(0), maxLiabilityMicros: integer.min(1), payload: z.unknown(),
});
const active = new Set(["launching", "running", "awaiting_acceptance", "paused"]);

function initialRecord(launch, now) {
  return {
    schemaVersion: ADAPTER_SCHEMA_VERSION,
    launchToken: launch.launchToken,
    attemptId: launch.attemptId,
    generation: launch.generation,
    requestHash: launchRequestHash(launch),
    launch,
    state: "launching",
    createdAtMs: now,
    lastBeatMs: now,
    receipt: null,
    notStarted: null,
    notStartedHistory: [],
    launchAttempt: 1,
    launchPending: true,
    observation: { state: "unknown", evidence: { reason: "launch_not_observed" }, observedAtMs: now },
    boundary: null,
    fenced: false,
    stopReason: null,
    stopProof: null,
    calls: launch.resume?.cumulative.calls || 0,
    spentMicros: launch.resume?.cumulative.spentMicros || 0,
    reservedMicros: 0,
    unresolvedMicros: 0,
    requests: {},
    recovery: null,
  };
}

function publicRecord(record) {
  return {
    schemaVersion: record.schemaVersion,
    launchToken: record.launchToken,
    attemptId: record.attemptId,
    generation: record.generation,
    state: record.state,
    receipt: record.receipt,
    notStarted: record.notStarted || null,
    notStartedHistory: [...(record.notStartedHistory || [])],
    launchAttempt: record.launchAttempt || 0,
    observation: record.observation || null,
    checkpointRef: record.launch?.resume?.checkpointRef || null,
    boundary: record.boundary,
    fenced: record.fenced,
    stopReason: record.stopReason,
    stopProof: record.stopProof,
    calls: record.calls,
    spentMicros: record.spentMicros,
    reservedMicros: record.reservedMicros,
    unresolvedMicros: record.unresolvedMicros,
    recovery: record.recovery,
  };
}

function observedRecord(record) {
  return { ...publicRecord(record), state: record.observation.state,
    evidence: record.observation.evidence };
}

export class CrewAdapter {
  constructor({ store, journalFile, supervisor, provider, boundary = null, publication = null,
    clock = () => Date.now(), adapterVersion = CREW_ADAPTER_VERSION, qualification = null,
    verifyQualification = () => false, backendVersion = boundary?.version || null } = {}) {
    if (!supervisor || !provider) throw new TypeError("crew adapter requires supervisor and provider");
    if (!store && !journalFile) throw new TypeError("crew adapter requires a durable launch journal");
    this.store = store || createFileStore(journalFile);
    this.supervisor = supervisor;
    this.provider = provider;
    this.boundary = boundary;
    this.publication = publication;
    this.clock = clock;
    this.adapterVersion = adapterVersion;
    this.backendVersion = backendVersion;
    this.qualification = qualification;
    this.verifyQualification = verifyQualification;
    this.inFlight = new Map();
  }

  async discover() {
    const discovered = this.supervisor.discover ? await this.supervisor.discover() : {};
    return { adapter: "crew", version: this.adapterVersion, ...discovered,
      capabilities: this.capabilities() };
  }

  capabilities(report = this.qualification) {
    const qualified = report?.result === "pass" && report?.adapterVersion === this.adapterVersion
      && report.backendVersion === this.backendVersion && report.sourceSha && report.signature
      && this.verifyQualification(report);
    const flags = report?.capabilities || {};
    return {
      effectClasses: qualified ? [...flags.effectClasses || []] : [],
      boundedSpend: Boolean(qualified && flags.boundedSpend),
      heartbeat: Boolean(qualified && flags.heartbeat),
      generationFencing: Boolean(qualified && flags.generationFencing),
      writeBoundary: Boolean(qualified && flags.writeBoundary),
      artifactForms: qualified ? [...flags.artifactForms || []] : [],
      qualified: Boolean(qualified),
    };
  }

  async admitResume(launch) {
    if (!launch.resume) return;
    const previous = await this.observe({ launchToken: launch.resume.previousLaunchToken,
      generation: launch.resume.previousGeneration });
    if (previous.attemptId !== launch.attemptId) {
      throw new HarnessError("attempt_conflict", "resume predecessor belongs to a different attempt");
    }
    if (previous.spentMicros !== launch.resume.cumulative.spentMicros
      || previous.calls !== launch.resume.cumulative.calls) {
      throw new HarnessError("attempt_conflict", "resume cumulative usage does not match its predecessor");
    }
    const checkpoint = previous.recovery?.artifact?.contentHash;
    if (checkpoint && checkpoint !== launch.resume.checkpointRef) {
      throw new HarnessError("attempt_conflict", "resume checkpoint does not match predecessor recovery");
    }
    if (previous.state !== "not_started" && previous.state !== "exited") {
      throw new HarnessError("attempt_conflict", "resume predecessor is live or has an unknown outcome");
    }
  }

  async persistObservation(launchToken, state, evidence) {
    const record = await this.store.update(launchToken, current => ({ ...current,
      observation: { state, evidence, observedAtMs: this.clock() } }));
    return observedRecord(record);
  }

  async launch(input) {
    const launch = normalizeLaunch(input);
    const requestHash = launchRequestHash(launch);
    await this.admitResume(launch);
    const existing = await this.store.get(launch.launchToken);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new HarnessError("idempotency_conflict", "launch token was used for a different payload");
      }
      let retryClaimed = false;
      await this.store.update(launch.launchToken, current => {
        if (current.state !== "launching" || current.launchPending || !current.notStarted) return current;
        retryClaimed = true;
        return { ...current, notStarted: null, launchAttempt: current.launchAttempt + 1,
          launchPending: true };
      });
      if (!retryClaimed) return this.observe({ launchToken: launch.launchToken });
      return this.start(launch);
    }
    const record = initialRecord(launch, this.clock());
    const claimed = await this.store.putIfAbsent(launch.launchToken, record);
    if (!claimed.created) {
      if (claimed.record.requestHash !== requestHash) {
        throw new HarnessError("idempotency_conflict", "launch token was used for a different payload");
      }
      return this.observe({ launchToken: launch.launchToken });
    }
    return this.start(launch);
  }

  async start(launch) {
    const attempt = (await this.store.get(launch.launchToken)).launchAttempt;
    let spawnAttempted = false;
    try {
      if (launch.contract.effectClass === "workspace" && !this.boundary) {
        throw new HarnessError("dispatch_unavailable", "workspace launch requires a qualified write boundary", 503);
      }
      let boundary = null, preparedBoundary = null;
      if (this.boundary) {
        preparedBoundary = await this.boundary.prepare(launch.manifest, launch.attemptId, launch.generation);
        boundary = { allowedPaths: preparedBoundary.allowedPaths, backend: preparedBoundary.backend,
          version: preparedBoundary.version, containmentId: preparedBoundary.containmentId,
          capabilityTestDigest: preparedBoundary.capabilityTestDigest };
        if (!boundary.allowedPaths || !boundary.backend || !boundary.version
          || !boundary.containmentId || !boundary.capabilityTestDigest) {
          throw new HarnessError("dispatch_unavailable", "boundary receipt is incomplete", 503);
        }
        await this.store.update(launch.launchToken, current => ({ ...current, boundary }));
      }
      spawnAttempted = true;
      const receipt = await this.supervisor.start(launch, { boundary, preparedBoundary });
      await this.store.update(launch.launchToken, current => ({ ...current, receipt,
        state: receipt.state || "running", launchPending: false, notStarted: null,
        lastBeatMs: this.clock() }));
    } catch (error) {
      if (!spawnAttempted || error.definitelyNotStarted === true) {
        let proved = false;
        const record = await this.store.update(launch.launchToken, current => {
          if (current.launchAttempt !== attempt || Object.keys(current.requests).length !== 0) return current;
          const notStarted = {
            schemaVersion: ADAPTER_SCHEMA_VERSION,
            status: "not_started",
            launchToken: current.launchToken,
            attemptId: current.attemptId,
            generation: current.generation,
            requestHash: current.requestHash,
            launchAttempt: attempt,
            evidence: spawnAttempted ? "supervisor_definitely_not_started" : "start_not_called",
            code: error.code || "launch_rejected",
            retryable: error.retryable === true,
            childStarted: false,
            providerRequestCount: 0,
            recordedAtMs: this.clock(),
          };
          proved = true;
          return { ...current, notStarted, notStartedHistory: [...current.notStartedHistory, notStarted],
            launchPending: false,
            observation: { state: "not_started", evidence: notStarted, observedAtMs: this.clock() } };
        });
        if (proved) return observedRecord(record);
      }
      await this.store.update(launch.launchToken, current => ({ ...current, launchPending: false,
        observation: { state: "unknown", evidence: { reason: "launch_outcome_unknown",
          code: error.code || "launch_unknown" }, observedAtMs: this.clock() } }));
      throw error;
    }
    return this.observe({ launchToken: launch.launchToken });
  }

  async observe(input) {
    const { launchToken, generation } = TokenSchema.parse(input);
    let record = await this.store.get(launchToken);
    if (!record) throw new HarnessError("attempt_conflict", "unknown launch token", 404);
    if (generation !== undefined && generation !== record.generation) {
      throw new HarnessError("attempt_conflict", "generation does not own this attempt");
    }
    if (record.notStarted) return this.persistObservation(launchToken, "not_started", record.notStarted);
    if (record.state === "cancelled" || record.state === "awaiting_acceptance" || record.state === "exited") {
      return this.persistObservation(launchToken, "exited",
        { stopProof: record.stopProof, receipt: record.receipt });
    }
    if (record.state === "stopping" || record.state === "reconciling") {
      return this.persistObservation(launchToken, "unknown",
        { reason: record.state, stopProof: record.stopProof });
    }
    if (active.has(record.state) && !record.fenced
      && this.clock() - record.lastBeatMs >= record.launch.limits.leaseSilenceMs) {
      await this.store.update(launchToken, current => {
        if (!active.has(current.state) || current.fenced) return current;
        return { ...current, state: "stopping", fenced: true, stopReason: "heartbeat-silence" };
      });
      try {
        record = await this.cancel({ launchToken, generation: record.generation, reason: "heartbeat-silence" });
        if (record.state === "cancelled") {
          return this.persistObservation(launchToken, "exited", { stopProof: record.stopProof });
        }
      } catch (error) {
        return this.persistObservation(launchToken, "unknown",
          { reason: "stop_outcome_unknown", code: error.code || "stop_unknown" });
      }
      return this.persistObservation(launchToken, "unknown", { reason: record.state, stopProof: record.stopProof });
    }
    let observed;
    try {
      observed = await this.supervisor.observe(launchToken, record.receipt);
    } catch (error) {
      return this.persistObservation(launchToken, "unknown",
        { reason: "supervisor_observe_failed", code: error.code || "observe_unknown" });
    }
    const state = observed?.state === "running" ? "running"
      : ["exited", "cancelled", "awaiting_acceptance", "stopped"].includes(observed?.state) ? "exited"
        : "unknown";
    record = await this.store.update(launchToken, current => {
      const next = active.has(current.state) && state !== "unknown"
        ? { ...current, receipt: observed.receipt || current.receipt,
          state: state === "running" ? "running" : "awaiting_acceptance", launchPending: false }
        : current;
      return { ...next, observation: { state, evidence: observed || { reason: "no_observation" },
        observedAtMs: this.clock() } };
    });
    return observedRecord(record);
  }

  async heartbeat(input) {
    const { launchToken, generation } = TokenSchema.parse(input);
    if (generation === undefined) throw new HarnessError("schema_invalid", "heartbeat requires generation", 422);
    const now = this.clock();
    const record = await this.store.update(launchToken, current => {
      requireGeneration(current, generation);
      if (!active.has(current.state)) return current;
      if (now - current.lastBeatMs >= current.launch.limits.leaseSilenceMs) {
        return { ...current, state: "stopping", fenced: true, stopReason: "heartbeat-silence" };
      }
      return { ...current, lastBeatMs: now };
    });
    if (record.stopReason === "heartbeat-silence" && record.state === "stopping") {
      return this.cancel({ launchToken, generation, reason: "heartbeat-silence" });
    }
    return publicRecord(record);
  }

  async inFlightBounds(input) {
    const { launchToken, generation } = TokenSchema.parse(input);
    const record = await this.store.get(launchToken);
    if (!record) throw new HarnessError("attempt_conflict", "unknown launch token", 404);
    if (generation !== undefined && generation !== record.generation) {
      throw new HarnessError("attempt_conflict", "generation does not own this attempt");
    }
    const remaining = Math.max(0, record.launch.limits.maxSpendMicros - record.spentMicros
      - record.reservedMicros - record.unresolvedMicros);
    const canCall = active.has(record.state) && !record.fenced && !record.launchPending
      && Boolean(record.receipt) && record.unresolvedMicros === 0
      && record.calls < record.launch.limits.maxCalls;
    return (record.launch.limits.windows || []).map(window => ({
      accountId: window.accountId,
      windowId: window.windowId,
      unit: window.unit,
      maxInFlightCharge: canCall ? Math.min(window.maxInFlightCharge, remaining) : 0,
    }));
  }

  forward(input) {
    const request = ForwardSchema.parse(input);
    const key = `${request.launchToken}\0${request.requestId}`;
    if (this.inFlight.has(key)) return this.inFlight.get(key);
    const pending = this.forwardReserved(request).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, pending);
    return pending;
  }

  async forwardReserved(request) {
    let record = await this.store.get(request.launchToken);
    if (!record) throw new HarnessError("attempt_conflict", "unknown launch token", 404);
    requireGeneration(record, request.generation);
    if (record.requests[request.requestId]) return record.requests[request.requestId].response;
    record = await this.store.update(request.launchToken, current => {
      requireGeneration(current, request.generation);
      if (current.requests[request.requestId]) return current;
      const windows = current.launch.limits.windows || [];
      if (windows.length > 0) {
        const bound = windows.find(window => window.accountId === request.accountId
          && window.windowId === request.windowId);
        if (!bound) {
          throw new HarnessError("schema_invalid", "provider request must name an admitted account/window", 422);
        }
        if (request.maxLiabilityMicros > bound.maxInFlightCharge) {
          throw new HarnessError("budget_deferred", "provider window in-flight bound exhausted", 429);
        }
      }
      if (current.unresolvedMicros > 0) {
        throw new HarnessError("budget_deferred", "unresolved provider liability requires reconciliation", 429);
      }
      if (current.calls + 1 > current.launch.limits.maxCalls) {
        throw new HarnessError("budget_deferred", "provider call bound exhausted", 429);
      }
      if (current.spentMicros + current.reservedMicros + current.unresolvedMicros
        + request.maxLiabilityMicros > current.launch.limits.maxSpendMicros) {
        throw new HarnessError("budget_deferred", "provider spend bound exhausted", 429);
      }
      return { ...current, calls: current.calls + 1,
        reservedMicros: current.reservedMicros + request.maxLiabilityMicros,
        requests: { ...current.requests, [request.requestId]: {
          accountId: request.accountId || null, windowId: request.windowId || null,
          maxLiabilityMicros: request.maxLiabilityMicros, state: "forwarded", response: null,
        } } };
    });
    const pending = record.requests[request.requestId];
    if (pending.response) return pending.response;
    let response;
    try {
      response = await this.provider.request({ ...request, attemptId: record.attemptId,
        accountBindingRef: record.launch.accountBindingRef });
    } catch (error) {
      await this.store.update(request.launchToken, current => ({ ...current,
        reservedMicros: Math.max(0, current.reservedMicros - request.maxLiabilityMicros),
        unresolvedMicros: current.unresolvedMicros + request.maxLiabilityMicros,
        requests: { ...current.requests, [request.requestId]: {
          ...current.requests[request.requestId], state: "unresolved",
        } } }));
      throw error;
    }
    const chargeMicros = response?.chargeMicros;
    if (chargeMicros !== null && !integer.safeParse(chargeMicros).success) {
      throw new TypeError("provider charge must be a non-negative integer or null");
    }
    if (chargeMicros !== null && chargeMicros > request.maxLiabilityMicros) {
      await this.cancel({ launchToken: request.launchToken, generation: request.generation,
        reason: "provider-overspend" });
      throw new HarnessError("budget_deferred", "provider exceeded its admitted liability", 429);
    }
    await this.store.update(request.launchToken, current => {
      const prior = current.requests[request.requestId];
      const reserved = Math.max(0, current.reservedMicros - prior.maxLiabilityMicros);
      const unresolved = chargeMicros === null
        ? current.unresolvedMicros + prior.maxLiabilityMicros : current.unresolvedMicros;
      return { ...current, reservedMicros: reserved, unresolvedMicros: unresolved,
        spentMicros: current.spentMicros + (chargeMicros ?? 0),
        requests: { ...current.requests, [request.requestId]: { ...prior,
          state: chargeMicros === null ? "unresolved" : "settled", response } } };
    });
    const estimateLimit = Math.floor(record.launch.limits.estimateMicros * 1.5);
    if (estimateLimit > 0 && record.spentMicros + (chargeMicros ?? 0) > estimateLimit) {
      await this.cancel({ launchToken: request.launchToken, generation: request.generation,
        reason: "spend-decision-required" });
    }
    return response;
  }

  async cancel(input) {
    const { launchToken, generation, reason = "cancelled" } = TokenSchema.extend({
      reason: text.optional(),
    }).parse(input);
    let record = await this.store.get(launchToken);
    if (!record) throw new HarnessError("attempt_conflict", "unknown launch token", 404);
    if (generation !== undefined && generation !== record.generation) {
      throw new HarnessError("attempt_conflict", "generation does not own this attempt");
    }
    record = await this.store.update(launchToken, current => ({ ...current,
      state: "stopping", fenced: true, stopReason: current.stopReason || reason }));
    await this.provider.fence?.({ launchToken, generation: record.generation });
    const proof = await this.supervisor.stop(launchToken, record.receipt);
    const reconciliation = await this.provider.reconcile?.({ launchToken,
      generation: record.generation }) || { pending: [] };
    const stopped = proof?.stopped === true && proof?.containmentEmpty === true;
    const pending = reconciliation.pending || [];
    record = await this.store.update(launchToken, current => {
      const reconciled = stopped && pending.length === 0
        && current.reservedMicros === 0 && current.unresolvedMicros === 0;
      return { ...current, stopProof: proof, state: reconciled ? "cancelled" : "reconciling",
        endedAtMs: reconciled ? this.clock() : null };
    });
    return publicRecord(record);
  }

  async handoff(input) {
    const { launchToken, generation, target = null } = TokenSchema.extend({
      target: z.unknown().optional(),
    }).parse(input);
    let record = await this.store.get(launchToken);
    if (!record) throw new HarnessError("attempt_conflict", "unknown launch token", 404);
    if (record.state !== "cancelled") {
      await this.cancel({ launchToken, generation, reason: "handoff" });
      record = await this.store.get(launchToken);
    }
    if (record.state !== "cancelled" || !this.publication) {
      return { ...publicRecord(record), readyForReplacement: false,
        claimsReleased: false, liabilitiesReleased: false };
    }
    const recovery = await this.publication.preserve(record.launch, record.stopProof);
    let verified = false;
    if (target?.verify) {
      verified = await target.verify({ baseSha: record.launch.baseSha, recovery });
    }
    record = await this.store.update(launchToken, current => ({ ...current, recovery }));
    return { ...publicRecord(record), readyForReplacement: verified,
      claimsReleased: false, liabilitiesReleased: false };
  }
}

export function createCrewAdapter(options) {
  return new CrewAdapter(options);
}
