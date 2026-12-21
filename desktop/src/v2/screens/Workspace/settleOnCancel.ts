// cancel() rejects .finished; nobody awaits it, so swallow that one rejection.
export function settleOnCancel<T extends { finished?: Promise<unknown> }>(motion: T): T {
  motion.finished?.catch(() => {});
  return motion;
}
