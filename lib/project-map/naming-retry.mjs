// A provider may refuse a call briefly even while the plan has plenty of quota.
// Share the pause across workers and retry the same input without spending its
// malformed-answer retry. The caller persists pause details for map show.
import { setTimeout as delay } from 'node:timers/promises';

export function retryAfterMs(result, attempt, now = Date.now()) {
  const text = [result.error, result.stderr, result.stdout].filter(Boolean).join('\n');
  const header = result.retryAfter ?? result.headers?.['retry-after'];
  if (header != null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(1, date - now);
  }
  const match = text.match(/(?:retry[-_ ]after|try again (?:in|after)|retry in)["'\s:=]*(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m)?/i);
  if (match) return Math.max(1, Number(match[1]) * (/^(?:ms|millisecond)/i.test(match[2] || '') ? 1 : /^(?:m|min)/i.test(match[2] || '') ? 60_000 : 1000));
  return Math.min(300_000, 60_000 * 2 ** attempt);
}

export function rateLimitedCall(run, { onPause, sleep = delay, now = Date.now, maxRetries = 5 } = {}) {
  let resumeAt = 0;
  const wait = async () => {
    while (resumeAt > now()) await sleep(Math.min(60_000, resumeAt - now()));
  };
  return async (...args) => {
    for (let attempt = 0; ; attempt++) {
      await wait();
      const result = await run(...args);
      const message = [result.error, result.stderr, result.stdout].filter(Boolean).join('\n');
      // Successful answers can mention limits in source descriptions. Only an
      // unsuccessful CLI response or an error envelope represents a refusal.
      const refused = !result.ok || /"(?:type|subtype)"\s*:\s*"(?:error|error_during_execution)"|"is_error"\s*:\s*true/.test(message);
      if (!refused || !/\b429\b|rate[ _-]?limit|too many requests/i.test(message)) return result;
      if (attempt >= maxRetries) {
        onPause?.({ reason: 'The naming service is still limiting calls. Saved work will resume on the next map update.', retryAt: null });
        return { ...result, ok: false, rateLimited: true };
      }
      resumeAt = Math.max(resumeAt, now() + retryAfterMs(result, attempt, now()));
      onPause?.({ reason: 'The naming service is limiting calls. The map is paused and will retry this batch.', retryAt: new Date(resumeAt).toISOString() });
      await wait();
      onPause?.(null);
    }
  };
}
