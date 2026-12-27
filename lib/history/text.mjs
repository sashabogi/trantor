import { RULES_PREFIX, RUNTIME_PREFIX, LESSONS_PREFIX, BUDGET_PREFIX, BUS_MESSAGE, BUS_MESSAGES, TAKEOVER_PREFIX, SEAT_NAME } from '../crew-preamble.mjs';
import { asString } from '../decode.mjs';
import { redact } from '../scrub.mjs';
import { ACK, isHarnessInjection, isBoilerplatePrompt, isInboxRemark, isGeneratedStartup } from '../../hooks/lib/focus-title.mjs';
export const normalize = text => String(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('ß', 'ss');
export const words = text => normalize(text).match(/[\p{L}\p{N}]+/gu) || [];
export function queryTerms(query) {
  if (String(query).length > 4096) throw new Error('History query is too long');
  return [...String(query).matchAll(/"([^"]+)"|([^\s"]+)/g)].map(m => words(m[1] || m[2]).join(' ')).filter(Boolean);
}
export function contentText(content) {
  if (asString(content) !== null) return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter(p => ['text', 'input_text', 'output_text'].includes(p?.type)).map(p => asString(p.text) || '').join('\n').trim();
}
const midTurnClosing = '\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.';
function unwrapMidTurn(text) {
  return text.replace(/^((?:\[Image #\d+\]\s*)*)The user sent a new message while you were working:\s*\n/, '$1')
    .replaceAll(midTurnClosing, '');
}
const machineTag = /<(\/?)(trantor-handoff|system-reminder|hook_result|recommended_plugins|turn_aborted|environment_context|task-notification|teammate-message|agent-message|cross-session-message|command-name|command-message|command-args|local-command-stdout|local-command-caveat)(?=\s|>)[^>]*>/gi;
function stripMachineBlocks(text) {
  const stack = [], spans = [];
  for (const match of text.matchAll(machineTag)) {
    const name = match[2].toLowerCase();
    if (!match[1]) { stack.push({ name, start: match.index }); continue; }
    const index = stack.findLastIndex(open => open.name === name);
    if (index < 0) continue;
    spans.push([stack[index].start, match.index + match[0].length]);
    stack.splice(index);
  }
  let end = 0, result = '';
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (from < end) continue;
    result += text.slice(end, from) + '\n';
    end = to;
  }
  return result + text.slice(end);
}
function cleanUserText(text) {
  text = unwrapMidTurn(text).replace(/<\/?pasted_content\b[^>]*>/gi, '');
  const withoutRules = text.replace(/(?:^|\n)# AGENTS\.md instructions(?: for [^\n]+)?\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/g, '\n');
  const withoutBlocks = stripMachineBlocks(withoutRules);
  const hadBlocks = withoutBlocks !== text;
  text = withoutBlocks.replace(/(?:^|\n)[ \t]*\[Request interrupted by user[^\]\n]*\][ \t]*(?:\n|$)/g, '\n');
  if (hadBlocks) text = text.split('\n').filter(line => !/^(?:Another Claude session sent a message\b|This came from another Claude session\b|That ["“]other Claude session["”] is an agent\b)/i.test(line.trim())).join('\n');
  return text.replace(/\n{3,}/g, '\n\n').trim();
}
export function displayMessage(role, text, meta) {
  if (!['user', 'assistant'].includes(role) || !text) return null;
  if (role === 'assistant') return { role: meta === true ? 'note' : 'agent', text: meta === true ? 'Agent or harness update' : redact(text) };
  text = cleanUserText(text);
  let idle = false;
  if (text.startsWith('{')) { try { idle = JSON.parse(text).type === 'idle_notification'; } catch {} }
  const note = meta === true || !text || idle || isHarnessInjection(text, true) || isBoilerplatePrompt(text, true);
  return { role: note ? 'note' : 'person', text: note ? 'Agent or harness update' : redact(text) };
}
function isHandoffAnnouncement(text) {
  const actions = text.trim().replace(/^(?:I(?:['’]ll| will)|Let me)\s+/i, '').replace(/[.!]+$/, '').split(/\s+and\s+/i);
  return /^(?:I(?:['’]ll| will)|Let me)\s+/i.test(text.trim()) && actions.every(action =>
    /^(?:first\s+)?(?:run\s+`?trantor claim`?|read\s+the handoff)(?:\s+(?:first|now))?$/i.test(action));
}
export function historyTitle(turn) {
  if (turn.role === 'note' || (turn.role === 'agent' && (isInboxRemark(turn.text) || isHandoffAnnouncement(turn.text)))) return '';
  const display = turn.role === 'person' ? displayMessage('user', turn.text) : turn;
  if (!display || display.role === 'note') return '';
  const text = afterTakeover(display.text).replace(/\[Image #\d+\]/g, '')
    .replace(/(["'`])\/[^\r\n]*?\1/g, '')
    .replace(/(^|\s)\/[^\r\n"'`]*?\.(?=[0-9]*[a-zA-Z])[a-zA-Z0-9]{1,12}(?=\s|$|[,;!?])/g, '$1')
    .replace(/(^|\s)\/[^\s"'`]+/g, '$1').replace(/\s+/g, ' ').trim();
  if (!text || ACK.test(text) || /^(?:done|check|pickup|pickup is fine as it is|pickup from where you left off|pickup from the previous session|reply with exactly:\s*ok)[\s.!]*$/i.test(text)) return '';
  return text.slice(0, 160);
}
export function scoreNormalized(normalized, terms) {
  let score = 0;
  for (const term of terms) {
    const needle = ' ' + term + ' ';
    if (!normalized.includes(needle)) return 0;
    score += normalized.split(needle).length - 1;
  }
  return score;
}
export function snippet(text, terms) {
  let folded = '', offset = 0;
  const positions = [];
  for (const character of text) {
    const value = normalize(character);
    folded += value;
    for (let i = 0; i < value.length; i++) positions.push(offset);
    offset += character.length;
  }
  const tokens = [...folded.matchAll(/[\p{L}\p{N}]+/gu)];
  let first = Infinity;
  for (const term of terms) {
    const phrase = term.split(' ');
    const index = tokens.findIndex((_, i) => phrase.every((word, n) => tokens[i + n]?.[0] === word));
    if (index >= 0) first = Math.min(first, positions[tokens[index].index]);
  }
  const start = Math.max(0, (Number.isFinite(first) ? first : 0) - 80);
  return (start ? '…' : '') + text.slice(start, start + 200) + (text.length > start + 200 ? '…' : '');
}

function runnerPrefix(text) {
  return [RULES_PREFIX, RUNTIME_PREFIX, LESSONS_PREFIX, BUDGET_PREFIX].some(p => text.startsWith(p));
}
function runnerSeat(text, project) {
  const prefix = [RULES_PREFIX, RUNTIME_PREFIX].find(p => text.startsWith(p));
  if (!prefix) return undefined;
  const match = /^([^: ]+):([^ ,\n]+)( on the trantor crew\. Goal:|, a seat on the trantor crew for project )/.exec(text.slice(prefix.length));
  return match && match[2] === project && SEAT_NAME.test(match[1]) ? match[1] : undefined;
}
function contractWords(text) {
  text = text.replace(/^\[[^\]\n]+\]:\s*/, '').replace(/^(?:hello|hi|hey)\b[,!]?\s*(?:team[,!]?\s*)?/i, '');
  const card = /^Contract[:,]?\s+(?:for\s+)?(?:card\s+)?#(\d+)(?:\s*\([^)\n]*\))?[.,:;\s-]*/i.exec(text);
  if (card) text = text.slice(card[0].length);
  if (card) {
    text = text.replace(/^Base:[^\n]+(?:\n|$)\s*/i, '');
    text = text.replace(/^(?:PROBLEM|GOAL|TASK|BUILD):\s*/i, '');
  }
  const title = historyTitle({ role: 'person', text: redact(text) });
  return title ? `${card ? '#' + card[1] + ' ' : ''}${title}`.slice(0, 160) : '';
}
export function crewTitleText(text) {
  text = cleanUserText(text);
  const marker = [BUS_MESSAGE, BUS_MESSAGES].map(m => ({ m, at: text.indexOf(m) })).filter(m => m.at >= 0).sort((a, b) => a.at - b.at)[0];
  if (marker && (marker.at === 0 || runnerPrefix(text))) {
    const messages = text.slice(marker.at + marker.m.length).trim().split(/\n(?=\[[^\]\n]+\]: )/);
    return messages.map(contractWords).find(Boolean) || '';
  }
  if (runnerPrefix(text)) {
    const contract = /(?:^|\n)(Contract (?:for card )?#\d+[^]*$)/i.exec(text);
    return contract ? contractWords(contract[1]) : '';
  }
  if (isBoilerplatePrompt(text, true) || isHarnessInjection(text, true)) return '';
  return contractWords(text);
}
// Observe the raw user message before display filtering turns bus envelopes into notes.
export function observeTitle(role, text, meta, state) {
  if (meta === true || !['user', 'assistant'].includes(role)) return;
  text = cleanUserText(text);
  if (!text) return;
  if (role === 'user' && !state.titleStarted) state.seat ||= runnerSeat(text, state.project);
  if (state.seat && role === 'user' && !state.contractTitle) state.contractTitle = crewTitleText(text);
  const display = displayMessage(role, text, meta);
  const startup = runnerSeat(text, state.project) || [LESSONS_PREFIX, BUDGET_PREFIX].some(p => text.startsWith(p));
  if (display && display.role !== 'note' && !startup) state.titleStarted = true;
}
function afterTakeover(text) {
  while (text.startsWith(TAKEOVER_PREFIX) || text.startsWith('FIRST run `trantor claim`') || /^\dYou have just taken over/.test(text)) {
    let end = 0;
    // Consume complete startup envelopes only; leave appended human words intact.
    for (const match of text.matchAll(/[.!?](?:\s+|$)/g)) {
      if (isGeneratedStartup(text.slice(0, match.index + 1))) { end = match.index + 1; break; }
    }
    if (!end) break;
    text = text.slice(end).trim();
  }
  return text;
}
