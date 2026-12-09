import { createHash } from 'node:crypto';
import { classifyAttemptVerification } from './dispatcher/acceptance.mjs';

// Card verdicts stay with the card so both persistence backends retain unmatched decisions.
export function recordCardVerdict({ card, move, rows, verifier, atMs }) {
  const bounce = card.status === 'done' && ['doing', 'failed'].includes(move.status);
  if (!(move.status === 'done' && card.status !== 'done') && !bounce) return null;
  const previous = (card.attemptVerdicts || []).findLast(v => v.acceptance?.result === 'pass');
  const revision = card.revision ?? card.cardRevision ?? null;
  const sha = move.note?.match(/verified at ([0-9a-f]{7,40})\b/i)?.[1]
    || (bounce ? previous?.acceptance?.testedSha : null) || card.artifact?.commitSha || card.commit || null;
  const verdict = { atMs, verifier, result: bounce ? 'fail' : 'pass', cardRevision: revision,
    testedSha: sha, reason: 'no bound attempt', acceptance: null };
  const candidates = rows.filter(row => {
    const a = row.attempt;
    return a && a.card === card.id && a.project === card.project && row.executionAttemptId == null
      && Number.isSafeInteger(revision) && revision >= 0 && a.cardRevision === revision
      && Date.parse(a.end) <= atMs && a.commit && sha && a.commit.startsWith(sha)
      && (!bounce || a.id === previous?.acceptance?.attemptId);
  }).sort((a, b) => Date.parse(b.attempt.end) - Date.parse(a.attempt.end)
    || b.attempt.id.localeCompare(a.attempt.id));
  if (new Set(candidates.map(row => row.attempt.commit)).size !== 1) return verdict;
  const attempt = candidates[0].attempt;
  const acceptance = { id: `card-${createHash('sha256').update(`${card.project}:${card.id}:${attempt.id}:${atMs}:${move.status}`).digest('hex')}`,
    verifier, cardRevision: revision, attemptId: attempt.id, artifactHash: attempt.commit,
    testedSha: attempt.commit, drill: move.drill || card.drill || '', result: verdict.result,
    evidenceRef: move.note || '', atMs };
  if (!classifyAttemptVerification({ ...attempt, acceptance }).acceptance) return verdict;
  return { ...verdict, testedSha: attempt.commit, reason: null, acceptance };
}

export function projectCardVerdicts(rows, cards) {
  const decisions = new Map();
  let unboundVerdicts = 0;
  for (const card of cards) {
    for (const verdict of card.attemptVerdicts || []) {
      if (!verdict.acceptance) { unboundVerdicts++; continue; }
      decisions.set(`${card.project}:${card.id}:${verdict.acceptance.attemptId}`, verdict.acceptance);
    }
  }
  return { unboundVerdicts, rows: rows.map(row => {
    const a = row.attempt;
    const acceptance = a && row.executionAttemptId == null
      ? decisions.get(`${a.project}:${a.card}:${a.id}`) : null;
    return acceptance ? { ...row, attempt: { ...a, acceptance } } : row;
  }) };
}
