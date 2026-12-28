import { isOperatorQuestion } from '../lib/inbox-question.mjs';
import { needsYouPeople } from './needs-you-people.mjs';
import { intakeNeedsYou } from './needs-you-intake.mjs';
export { chatNeedsYou } from './needs-you-chat.mjs';

export const needsYouOrder = (a, b) => a.ts - b.ts || a.id.localeCompare(b.id);

const closed = new Set(['done', 'failed', 'stale', 'cancelled']);
export const personKey = (state, identity) => needsYouPeople(state).key(identity);
export function needsYouItem(kind, id, project, from, ts, title, path, body, detail) {
  return { id: `${kind}:${project}:${id}`, kind, project, from: from || '', ts: ts || 0,
    title, answer: { path, body: { project, ...body } }, detail };
}

// Match screen_prompt.rs: strip only countdown words in the last automatic-action sentence, never commands.
export function stableNeedsYouTitle(text = '') {
  const phrase = 'Claude Code will automatically ', at = text.lastIndexOf(phrase);
  if (at < 0) return text;
  let afterIn = false, result = text.slice(0, at);
  for (const word of text.slice(at).split(/\s+/)) {
    if (afterIn && /^[0-9][0-9:hms,.]*$/.test(word)) continue;
    afterIn = word === 'in';
    if (word) result += `${word} `;
  }
  return result;
}

function indexes(state) {
  const requests = new Map(), answers = new Map();
  for (const row of state.requests) requests.set(`${row.type}:${row.ref}`, row);
  for (const message of state.messages) {
    if (!message.re || ['receipt', 'status', 'ask'].includes(message.kind)) continue;
    if (!answers.has(message.re)) answers.set(message.re, new Set());
    answers.get(message.re).add(message.to);
  }
  return { request: (type, ref) => requests.get(`${type}:${ref}`), answers };
}

function questionRows(state, index, add) {
  for (const message of state.messages) {
    if (!isOperatorQuestion(message)) continue;
    const request = index.request('question', message.id);
    if ((request && request.state !== 'open') || index.answers.get(message.id)?.has(message.from)) continue;
    const title = [message.text, ...(request?.input?.added || []).map(entry => entry.text)].join('\n\n');
    const detail = { ...message, inboxQuestion: { state: 'open' } };
    add(needsYouItem('ask', message.id, message.project, message.from, message.ts, title,
      '/send', { to: message.from, re: message.id }, detail), { to: message.to });
  }
}

function decisionRows(ctx, index, add) {
  const open = (type, ref) => !index.request(type, ref) || index.request(type, ref).state === 'open';
  for (const hold of ctx.overseer.listHolds()) {
    if (hold.status !== 'pending' || !open('hold', hold.id)) continue;
    add(needsYouItem('hold', hold.id, hold.project, hold.session, hold.ts, `Both want ${hold.file}: held for your go`,
      '/hold/decide', { id: hold.id }, hold));
  }
  for (const proposal of ctx.state.proposals) {
    if (proposal.status !== 'pending' || !open('proposal', proposal.id)) continue;
    add(needsYouItem('proposal', proposal.id, proposal.project, proposal.session, proposal.ts, proposal.scope,
      '/proposal/decide', { id: proposal.id }, proposal));
  }
  for (const card of ctx.state.tasks) {
    if (card.needsApproval && !closed.has(card.status) && open('approval', card.id)) {
      const detail = { id: card.id, title: card.title, text: String(card.summary || '').slice(0, 220), who: card.by || '', priority: card.priority || '' };
      add(needsYouItem('approval', card.id, card.project, card.by, card.ts, card.title,
        '/capture/approve', { id: card.id }, detail));
    }
    if (card.status !== 'testing' || !card.tryIt || !open('try', card.tryIt.id)) continue;
    add(needsYouItem('try', card.tryIt.id, card.project, card.tryIt.by, card.tryIt.at, card.tryIt.what,
      '/task/try-answer', { id: card.id, tryId: card.tryIt.id }, { card: card.id, ...card.tryIt }),
    { deferrals: index.request('try', card.tryIt.id)?.deferrals || {} });
  }
}

export function prepareNeedsYou(ctx) {
  const groups = new Map(), signatures = new Map(), index = indexes(ctx.state);
  function add(row, extra = {}) {
    if (!row.project && row.kind !== 'intake') return;
    if (!groups.has(row.project)) groups.set(row.project, []);
    groups.get(row.project).push({ row, ...extra });
    signatures.set(row.id, JSON.stringify([row.id, row.kind, stableNeedsYouTitle(row.title)]));
  }
  questionRows(ctx.state, index, add);
  decisionRows(ctx, index, add);
  intakeNeedsYou(ctx.state, add);
  for (const row of ctx.listNeedsYouChat()) add(row);
  for (const group of groups.values()) group.sort((a, b) => needsYouOrder(a.row, b.row));
  return { groups, signatures, people: needsYouPeople(ctx.state, ctx.scopeAllows), canRead: ctx.canRead,
    canReadIntake: identity => ctx.authorize({ identity }, 'GET', '/intake', '').ok };
}

function visibleRows(prepared, identity, project, rows, who, now) {
  const visible = rows.filter(entry => !entry.to || prepared.people.addressed(identity, { project, to: entry.to }));
  const asks = new Set(), tools = new Set();
  for (const { row } of visible) if (row.kind === 'ask') {
    asks.add(row.detail.id);
    if (row.detail.toolId) tools.add(row.detail.toolId);
  }
  const result = [];
  for (const { row, deferrals } of visible) {
    if (row.kind === 'question' && (asks.has(row.detail.messageId) || asks.has(row.detail.askId) || tools.has(row.answer.body.toolId))) continue;
    if (row.kind === 'try') result.push({ ...row, deferredUntil: deferrals[who]?.until > now ? deferrals[who].until : null });
    else if (row.kind === 'ask') result.push({ ...row, answer: { ...row.answer, body: { ...row.answer.body, from: identity.name } } });
    else result.push(row);
  }
  return result;
}

export function selectNeedsYou(prepared, identity, project = '', now = Date.now(), ordered = true) {
  const needsYou = [], toTry = [], projects = [], who = prepared.people.key(identity);
  for (const [name, entries] of prepared.groups) {
    if (project && project !== name) continue;
    // Unfiled recordings have no project; use the intake route's existing authorization decision.
    if (name ? !prepared.canRead({ identity }, name) : !prepared.canReadIntake(identity)) continue;
    const count = { project: name, needsYou: 0, toTry: 0 };
    for (const row of visibleRows(prepared, identity, name, entries, who, now)) {
      if (row.kind === 'try') { toTry.push(row); if (!row.deferredUntil) count.toTry++; }
      else { needsYou.push(row); count.needsYou++; }
    }
    if (count.needsYou || entries.some(entry => entry.row.kind === 'try')) projects.push(count);
  }
  if (ordered) { needsYou.sort(needsYouOrder); toTry.sort(needsYouOrder); projects.sort((a, b) => a.project.localeCompare(b.project)); }
  return { needsYou, toTry, counts: { needsYou: needsYou.length, toTry: projects.reduce((n, p) => n + p.toTry, 0) }, projects };
}

export const needsYouView = (ctx, identity, project = '', now = Date.now()) => selectNeedsYou(prepareNeedsYou(ctx), identity, project, now);
