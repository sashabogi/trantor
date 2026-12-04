export function dispatcherEndpoint(method, path, query) {
  return path === '/dispatch' || path.startsWith('/dispatch/') || path.startsWith('/dispatcher/')
    || method === 'POST' && path === '/advise'
    || method === 'GET' && path === '/capacity' && query.version !== undefined;
}

export function dispatcherUnavailable({ req, res, P, q, ctx }) {
  if (!dispatcherEndpoint(req.method, P, q)) return false;
  if (ctx.AUTH_MODE !== 'off' && ctx.dispatcher) return false;
  const code = 'dispatch_unavailable';
  return ctx.json(res, 503, { schemaVersion: 1, code,
    reasons: [{ code, resource: null, retryAtMs: null }], retryable: true });
}
