import { z } from "zod";
import { ADAPTER_SCHEMA_VERSION, CREW_ADAPTER_VERSION, HarnessError, createFileStore,
  launchRequestHash, normalizeLaunch, requireGeneration } from "./contract.mjs";

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const TokenSchema = z.object({ launchToken: text, generation: z.number().int().positive().optional() });
const ForwardSchema = z.strictObject({
  launchToken: text, generation: z.number().int().positive(), requestId: text,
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
    boundary: null,
    fenced: false,
    stopReason: null,
    stopProof: null,
    calls: 0,
    spentMicros: 0,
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

  async launch(input) {
    const launch = normalizeLaunch(input);
    const requestHash = launchRequestHash(launch);
    if (launch.contract.effectClass === "workspace" && !this.boundary) {
      throw new HarnessError("dispatch_unavailable", "workspace launch requires a qualified write boundary", 503);
    }
    const existing = await this.store.get(launch.launchToken);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new HarnessError("idempotency_conflict", "launch token was used for a different payload");
      }
      return this.observe({ launchToken: launch.launchToken });
    }
    const record = initialRecord(launch, this.clock());
    const claimed = await this.store.putIfAbsent(launch.launchToken, record);
    if (!claimed.created) {
      if (claimed.record.requestHash !== requestHash) {
        throw new HarnessError("idempotency_conflict", "launch token was used for a different payload");
      }
      return this.observe({ launchToken: launch.launchToken });
    }
    let spawnAttempted = false;
    try {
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
        state: receipt.state || "running", lastBeatMs: this.clock() }));
    } catch (error) {
      if (!spawnAttempted || error.definitelyNotStarted === true) {
        await this.store.update(launch.launchToken, current => ({ ...current, state: "failed",
          endedAtMs: this.clock() }));
      }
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
    if (active.has(record.state) && !record.fenced
      && this.clock() - record.lastBeatMs >= record.launch.limits.leaseSilenceMs) {
      await this.store.update(launchToken, current => {
        if (!active.has(current.state) || current.fenced) return current;
        return { ...current, state: "stopping", fenced: true, stopReason: "heartbeat-silence" };
      });
      return this.cancel({ launchToken, generation: record.generation, reason: "heartbeat-silence" });
    }
    const observed = await this.supervisor.observe(launchToken, record.receipt);
    record = await this.store.update(launchToken, current => {
      if (!active.has(current.state)) return current;
      return { ...current, receipt: observed.receipt || current.receipt,
        state: observed.state || current.state };
    });
    return publicRecord(record);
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
      if (current.calls + 1 > current.launch.limits.maxCalls) {
        throw new HarnessError("budget_deferred", "provider call bound exhausted", 429);
      }
      if (current.spentMicros + current.reservedMicros + request.maxLiabilityMicros
        > current.launch.limits.maxSpendMicros) {
        throw new HarnessError("budget_deferred", "provider spend bound exhausted", 429);
      }
      return { ...current, calls: current.calls + 1,
        reservedMicros: current.reservedMicros + request.maxLiabilityMicros,
        requests: { ...current.requests, [request.requestId]: {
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
    if (record.state !== "cancelled") record = await this.cancel({ launchToken, generation, reason: "handoff" });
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
