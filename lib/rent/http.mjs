// #19232: calls to a rental service with its key. The key goes to that service or to a stand-in on this computer, nowhere else.
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+$/;

export const wait = ms => new Promise(done => setTimeout(done, ms));

/** `reason(answer)`: what the service says when it refuses. */
export function rentalService({ name, home, api, variable, key, reason, request = fetch, pause = wait }) {
  if (api !== home && !LOOPBACK.test(api)) throw new Error(`${variable} may only name a stand-in on 127.0.0.1`);

  async function call(method, path, { body, headers = {} } = {}) {
    const response = await request(`${api}${path}`, { method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${key}`, ...(body && { "content-type": "application/json" }), ...headers },
      ...(body && { body: JSON.stringify(body) }) });
    if (response.status === 204) return null;
    const answer = await response.json().catch(() => ({}));
    if (response.ok && answer?.success !== false) return answer;
    const said = String(reason(answer ?? {}) || "no reason given").replaceAll(key, "<key>").slice(0, 300);
    throw Object.assign(new Error(`${name} refused (HTTP ${response.status}): ${said}`), { status: response.ok ? 400 : response.status });
  }

  // Slow answers and overload are worth another try. A refusal is not.
  async function steady(method, path, options) {
    for (let attempt = 1; ; attempt++) {
      try { return await call(method, path, options); }
      catch (error) {
        if (attempt === 4 || (error.status && error.status !== 429 && error.status < 500)) throw error;
        await pause(1000 * 2 ** attempt);
      }
    }
  }

  /** Asks until `gone()` is true. A refused key ends it at once. */
  async function endFor(path, gone) {
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        await call("DELETE", path).catch(error => { if (error.status !== 404) throw error; });
        if (await gone()) return true;
      } catch (error) { if (error.status === 401 || error.status === 403) throw error; }
      await pause(1000 * attempt);
    }
    return false;
  }
  return { call, steady, endFor };
}
