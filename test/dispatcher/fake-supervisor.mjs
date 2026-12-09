export function createFakeBoundary() {
  return {
    version: "fake-v1",
    prepare: async (manifest, attemptId, generation) => ({
      backend: "fake", version: "fake-v1",
      allowedPaths: manifest.map(item => `${item.mode}:${item.kind}:${item.key}`),
      containmentId: `${attemptId}-${generation}`, capabilityTestDigest: "sha256:fake-boundary",
    }),
  };
}

export function createFakeSupervisor(faults = {}) {
  const attempts = new Map();
  let nextPid = 1000;
  let launches = 0;
  return {
    launches: () => launches,
    attempts,
    discover: () => ({ host: "fake-host", supervisor: "fake-v1" }),
    async start(launch) {
      if (faults.timeoutBeforeSpawn) {
        const error = new Error("timeout before spawn");
        error.definitelyNotStarted = true;
        error.code = "launch_timeout";
        error.retryable = true;
        throw error;
      }
      launches++;
      const receipt = { processId: nextPid++, sessionId: `session-${launches}`,
        startIdentity: `start-${launches}`, bootId: "fake-boot", launchToken: launch.launchToken,
        state: "running" };
      attempts.set(launch.launchToken, { launch, receipt, state: "running",
        children: faults.orphanChild ? [receipt.processId + 10_000] : [], stopped: false });
      if (faults.lostLaunchAck || faults.timeoutAfterSpawn) {
        throw new Error("launch acknowledgement lost");
      }
      return receipt;
    },
    async observe(token, prior) {
      if (faults.observeCrash) throw new Error("supervisor observation unavailable");
      const attempt = attempts.get(token);
      if (!attempt) return { state: "launching", receipt: prior || null, uncertain: true };
      return { state: attempt.state, receipt: attempt.receipt };
    },
    async stop(token) {
      const attempt = attempts.get(token);
      if (faults.stopCrash) throw new Error("injected stop crash");
      if (!attempt) return { stopped: false, containmentEmpty: false, reason: "unknown launch" };
      if (attempt.stopped && attempt.proof?.containmentEmpty) return attempt.proof;
      attempt.state = "stopping";
      attempt.stopped = true;
      attempt.receipt.state = "stopped";
      const containmentEmpty = attempt.children.length === 0;
      attempt.state = containmentEmpty ? "cancelled" : "stopping";
      attempt.proof = { stopped: true, containmentEmpty,
        processStartIdentity: attempt.receipt.startIdentity, bootId: attempt.receipt.bootId,
        descendantCount: attempt.children.length };
      return attempt.proof;
    },
    complete(token) {
      const attempt = attempts.get(token);
      if (attempt) {
        attempt.state = "awaiting_acceptance";
        attempt.receipt.state = "exited";
      }
    },
    resolveOrphan(token) {
      const attempt = attempts.get(token);
      if (attempt) attempt.children = [];
    },
  };
}

export function createFakeProvider(faults = {}) {
  const requests = new Map();
  const fenced = new Set();
  const pending = new Map();
  return {
    requests,
    fenced,
    async request(input) {
      if (fenced.has(`${input.launchToken}:${input.generation}`)) throw new Error("generation fenced");
      if (requests.has(input.requestId)) return requests.get(input.requestId).response;
      if (faults.lateReply) {
        pending.set(input.requestId, input);
        throw new Error("provider reply delayed");
      }
      const response = { requestId: input.requestId,
        chargeMicros: faults.nullSpend ? null : (faults.chargeMicros ?? input.estimateMicros) };
      requests.set(input.requestId, { input, response });
      return response;
    },
    async fence({ launchToken, generation }) {
      fenced.add(`${launchToken}:${generation}`);
    },
    async reconcile({ launchToken }) {
      const unresolved = [...pending.entries()].filter(([, input]) => input.launchToken === launchToken);
      return { pending: unresolved.map(([requestId, input]) => ({ requestId,
        maxLiabilityMicros: input.maxLiabilityMicros })) };
    },
    settleLate(requestId, chargeMicros = 0) {
      const input = pending.get(requestId);
      if (!input) return null;
      pending.delete(requestId);
      const response = { requestId, chargeMicros };
      requests.set(requestId, { input, response });
      return response;
    },
  };
}
