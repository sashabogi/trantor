import { needsYouItem } from './needs-you.mjs';

function answeredPrompts(state) {
  const sent = new Set();
  for (const p of state.sessionPrompts) {
    if (p.kind === 'answer' && (['queued', 'claimed', 'delivered', 'sent'].includes(p.status) || p.outcome === 'stale')) {
      sent.add(JSON.stringify([p.project, p.session, p.toolId]));
    }
  }
  return sent;
}

function onScreen(block, mirror) {
  if (mirror.meta.agent !== 'claude' || !mirror.prompt) return false;
  const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
  const shown = normalize(`${mirror.prompt.title} ${mirror.prompt.text || ''}`);
  return block.ask.some(question => {
    const text = normalize(question?.question);
    return text && shown.includes(text);
  });
}

const isQuestion = block => (block?.kind === 'ask' || block?.tool === 'AskUserQuestion')
  && Array.isArray(block.ask) && block.ask.length > 0;

export function chatNeedsYou(mirrors, state) {
  const rows = new Map(), answers = answeredPrompts(state);
  for (const [project, mirror] of mirrors) {
    const sent = toolId => answers.has(JSON.stringify([project, mirror.session, toolId]));
    let ordinaryQuestion = false;
    const turns = [...mirror.turns.values()].sort((a, b) => a.idx - b.idx);
    // herdr's blocked bit can arrive late. Transcript questions remain actionable until
    // answered or actual conversation progress follows them; queued/empty turns are not progress.
    const progressed = turns.filter(turn => !turn.queued && ['user', 'assistant'].includes(turn.role)
      && turn.blocks.length && !turn.blocks.some(isQuestion)).at(-1)?.idx ?? -1;
    for (const turn of turns) {
      if (turn.queued) continue;
      for (const block of turn.blocks) {
        const toolId = String(block?.toolId || block?.tool_id || '');
        // A question asked from a script stays open while the conversation goes on beside it.
        if (!toolId || !isQuestion(block) || (turn.idx < progressed && !toolId.startsWith('repl_'))) continue;
        const key = `${project}:${mirror.session}:${toolId}`, mirrored = onScreen(block, mirror);
        ordinaryQuestion ||= mirrored;
        if (block.answer != null || block.done === true) { rows.delete(key); continue; }
        if (sent(toolId) || (mirrored && sent(mirror.prompt.id))) continue;
        rows.set(key, needsYouItem('question', `${mirror.session}:${toolId}`, project, mirror.host, turn.ts || mirror.questionSince?.get(toolId),
          String(block.ask[0]?.question || block.text || ''), '/session/answer',
          { project, session: mirror.session, toolId }, block));
      }
    }
    // Claude's screen fallback can show the ask already in its transcript under a screen_ id.
    // Keep its structured answer target, including while that answer is in transit.
    const prompt = mirror.prompt, duplicate = mirror.meta.agent === 'claude' && ordinaryQuestion;
    if (mirror.meta.blocked && prompt && !duplicate && !sent(prompt.id)) {
      const key = `${project}:${mirror.session}:${prompt.id}`;
      if (!rows.has(key)) rows.set(key, needsYouItem('terminal', `${mirror.session}:${prompt.id}`, project, mirror.host,
        prompt.since, prompt.title || prompt.text, '/session/answer',
        { project, session: mirror.session, toolId: prompt.id }, prompt));
    }
  }
  return [...rows.values()];
}
