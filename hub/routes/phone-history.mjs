import { SEAT_NAME } from '../../lib/crew-preamble.mjs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/* Wire contract (#18519), all calls signed; phone needs project approver, Mac project owner (same as crew claims).
Phone POST /phone/history {"project":"alpha","op":"search","query":"words","limit":50} -> 200 {"id":"<uuid>"}.
Other questions: {"project":"alpha","op":"list","before":"<cursor>","limit":50} or {"project":"alpha","op":"show","chat":"<chat>","around":1,"limit":100}; optional fields may be omitted.
List/search may include "excludeSeats":true to omit crew chats before paging and counting. Omitted/false keeps all chats.
Older hubs drop this unknown field; older Macs ignore it: both still answer with inclusive pages.
Only the addressed Mac's GET /stream?events=1 receives event: ev, data: {"type":"history.requested","project":"alpha","host":"studio-mac","id":"<uuid>","ts":123}.
Mac POST /phone/history/claim {"id":"<uuid>"} -> 200 {"ok":true,"request":{"id":"<uuid>","project":"alpha","op":"search","query":"words","limit":50}}; defaults are 50 list/search, 100 show.
Mac POST /phone/history/answer {"id":"<uuid>","answer":{"hits":[],"total":0,"chats":0,"indexing":false,"done":0,"of":0}} -> 200 {"ok":true}.
List answer: {"chats":[{"chat":"c","agent":"codex","title":"Title","startedAt":"time","endedAt":"time","turns":1,"ended":"ended"}],"total":1,"next":null,"indexing":false,"done":0,"of":0}.
Show answer: {"chat":"c","total":1,"turns":[{"turn":1,"role":"person","at":"time","text":"words"}],"indexing":false,"done":0,"of":0}.
Search hits: {"chat":"c","turn":1,"role":"person","at":"time","text":"words","title":"Title"}; history off answer: {"enabled":false,"message":"History is off (history.enabled=false)."}.
Chat ended is "handed-over", "open", "stopped" or "ended"; turn roles are "person", "agent" or "note". Unknown extra fields are dropped from questions and answers.
Mac failure: POST /phone/history/answer {"id":"<uuid>","status":"no-answer"} -> 200 {"ok":true} (no error text).
Phone GET /phone/history?id=<uuid> -> 200 {"id":"<uuid>","status":"waiting"}, {"id":"<uuid>","status":"done","answer":{"hits":[],"total":0,"chats":0,"indexing":false,"done":0,"of":0}}, or {"id":"<uuid>","status":"no-answer"}.
No claim in 15 seconds -> no-answer; claims cannot renew or repeat (409). Answer requires the claiming key; wrong Mac/scope 403, unseen/other-phone/expired ID 404, invalid fields 400, answer >262144 UTF-8 bytes 413, capacity 429.
The generic _op cache is refused (400) on these routes. Questions and answers expire 120 seconds after asking (even idle); restart loses all. At most 8 waiting questions/key; admitting a ninth retained question drops that key's oldest finished question (done or no-answer, then 404 on polling). At most 128 questions overall, 50 chats/hits or 100 turns/answer. Claimed requests remain waiting until answered or expired. Poll responses use Cache-Control: no-store.
*/
const KEEP_MS = 120000;
const CLAIM_MS = 15000;
const ANSWER_BYTES = 256 * 1024;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string();
const questionSchema = z.object({ project: z.string().min(1).max(80), op: z.enum(['list', 'show', 'search']),
  query: text.max(4096).optional(), chat: text.min(1).max(512).optional(), before: text.max(2048).optional(),
  excludeSeats: z.boolean().optional(), around: count.positive().optional(), limit: count.positive().max(100).optional() });
const progress = { indexing: z.boolean(), done: count, of: count };
const seat = text.max(60).regex(SEAT_NAME).optional();
const turn = { turn: count.positive(), role: z.enum(['person', 'agent', 'note']), at: text, text };
const answers = {
  list: z.object({ chats: z.array(z.object({ chat: text, agent: text, seat, title: text, startedAt: text,
    endedAt: text.nullable(), turns: count, ended: z.enum(['handed-over', 'open', 'stopped', 'ended']) })).max(50), total: count, next: text.nullable(), ...progress }),
  show: z.object({ chat: text, total: count, turns: z.array(z.object(turn)).max(100), ...progress }),
  search: z.object({ hits: z.array(z.object({ chat: text, ...turn, seat, title: text })).max(50), total: count, chats: count, ...progress }),
};
const off = z.object({ enabled: z.literal(false), message: text });

export function createPhoneHistoryRuntime({ state, pushEventToStreams, now = Date.now }) {
  const questions = new Map();
  function remove(id) {
    clearTimeout(questions.get(id)?.timer);
    questions.delete(id);
  }
  function prune() {
    for (const [id, row] of questions) {
      if (now() >= row.expires) remove(id);
      else if (!row.claimant && row.status === 'waiting' && now() >= row.claimBy) {
        row.status = 'no-answer';
        delete row.request;
      }
    }
  }
  async function route({ req, res, q, P, auth, ctx }) {
    if (!['/phone/history', '/phone/history/claim', '/phone/history/answer'].includes(P)) return false;
    const { body, json, canon, scopeAllows } = ctx;
    res.setHeader('Cache-Control', 'no-store');
    prune();
    const b = req.method === 'POST' ? await body(req) : q;
    // The generic operation cache outlives this store; never cache a claim's question there.
    if (b?._op !== undefined) return json(res, 400, { error: 'history does not support operation caching' });
    const signer = auth?.pubkey;
    if (!signer) return json(res, 401, { error: 'signature required' });
    if (P === '/phone/history' && req.method === 'POST') {
      const parsed = questionSchema.safeParse(b);
      if (!parsed.success) return json(res, 400, { error: 'invalid history question' });
      const request = parsed.data;
      request.project = canon(request.project);
      if (!request.project || ['*', 'all'].includes(request.project)) return json(res, 400, { error: 'one explicit project required' });
      if (!scopeAllows(auth.identity, request.project, 'approver')) return json(res, 403, { error: 'approver project scope required' });
      request.limit ??= request.op === 'show' ? 100 : 50;
      if ((request.op !== 'show' && request.limit > 50) || (request.op === 'show' && !request.chat)
        || (request.op === 'search' && !request.query?.trim())) return json(res, 400, { error: 'invalid history question' });
      const own = [...questions].filter(([, row]) => row.signer === signer);
      const waiting = own.filter(([, row]) => row.status === 'waiting');
      const finished = own.filter(([, row]) => row.status !== 'waiting');
      const evict = finished.slice(0, Math.max(0, own.length - 7));
      if (waiting.length >= 8 || questions.size - evict.length >= 128) {
        return json(res, 429, { error: 'history question capacity reached' });
      }
      for (const [oldId] of evict) remove(oldId);
      const id = randomUUID(), ts = now();
      const host = Object.hasOwn(state.chatHosts, request.project) ? state.chatHosts[request.project]?.host : '';
      const timer = setTimeout(() => remove(id), KEEP_MS);
      timer.unref();
      questions.set(id, { signer, host, project: request.project, request: { id, ...request },
        claimBy: ts + CLAIM_MS, expires: ts + KEEP_MS, status: 'waiting', timer });
      if (host) pushEventToStreams({ type: 'history.requested', project: request.project, host, id, ts });
      return json(res, 200, { id });
    }
    const row = questions.get(b?.id);
    if (!row) return json(res, 404, { error: 'history question not found' });
    if (P === '/phone/history' && req.method === 'GET') {
      if (row.signer !== signer) return json(res, 404, { error: 'history question not found' });
      if (!scopeAllows(auth.identity, row.project, 'approver')) return json(res, 403, { error: 'approver project scope required' });
      const view = { id: b.id, status: row.status };
      if (row.status === 'done') view.answer = row.answer;
      return json(res, 200, view);
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    if (!scopeAllows(auth.identity, row.project, 'owner') || !row.host || auth.identity?.name !== row.host) {
      return json(res, 403, { error: 'addressed project owner required' });
    }
    if (P === '/phone/history/claim') {
      if (row.status !== 'waiting' || row.claimant) return json(res, 409, { error: 'no claimable history question' });
      row.claimant = signer;
      return json(res, 200, { ok: true, request: row.request });
    }
    if (row.status !== 'waiting' || row.claimant !== signer) return json(res, 409, { error: 'no matching live claim' });
    if (b.status === 'no-answer' && b.answer === undefined) row.status = 'no-answer';
    else {
      if (b.answer === undefined || b.status !== undefined) return json(res, 400, { error: 'history answer required' });
      if (Buffer.byteLength(JSON.stringify(b.answer)) > ANSWER_BYTES) return json(res, 413, { error: 'history answer exceeds 256 KB' });
      const parsed = z.union([answers[row.request.op], off]).safeParse(b.answer);
      if (!parsed.success || (row.request.op === 'show' && parsed.data.chat !== undefined && parsed.data.chat !== row.request.chat)) {
        return json(res, 400, { error: 'invalid history answer' });
      }
      row.answer = parsed.data;
      row.status = 'done';
    }
    delete row.request;
    return json(res, 200, { ok: true });
  }
  return { route };
}
