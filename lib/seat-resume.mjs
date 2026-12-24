// #17932: what a runner takes along when it restarts onto a new release. The seat record carries it; the
// environment only says that the new process continues the old one.
export const RESUME_MARK = JSON.stringify({ resume: true });

export function saveForRelease(seat, { cursor, wake, bcast, seen, ask, park, card, sid, attempts, ...resume }) {
  seat.update({ cursor, wake, bcast, seen, ask, park, card, sid: sid || "", attempts, resume });
}

/// The state to continue from, null for a cold start. A runner from before the record passed all of it in the environment.
export function releaseStateFrom(passed, state) {
  if (!passed?.resume) return passed;
  if (!state.resume) return null;
  return { ...state.resume, cursor: state.cursor, parkState: state.park, sessionCard: state.card, sid: state.sid,
    retryAt: state.attempts.retryAt, deliveryFails: state.attempts.fails, noDeliveryRetry: state.attempts.noDelivery };
}
