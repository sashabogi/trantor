import { asString } from '../decode.mjs';
import { redact } from '../scrub.mjs';
import { ACK, isHarnessInjection, isBoilerplatePrompt, isInboxRemark } from '../../hooks/lib/focus-title.mjs';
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
const machineTag = /<(\/?)(system-reminder|hook_result|recommended_plugins|turn_aborted|environment_context|task-notification|teammate-message|agent-message|cross-session-message|command-name|command-message|command-args|local-command-stdout|local-command-caveat)(?=\s|>)[^>]*>/gi;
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
export function historyTitle(turn) {
  if (turn.role === 'note' || (turn.role === 'agent' && isInboxRemark(turn.text))) return '';
  const text = turn.text.replace(/\[Image #\d+\]/g, '')
    .replace(/(["'`])\/[^\r\n]*?\1/g, '')
    .replace(/(^|\s)\/[^\r\n"'`]*?\.(?=[0-9]*[a-zA-Z])[a-zA-Z0-9]{1,12}(?=\s|$|[,;!?])/g, '$1')
    .replace(/(^|\s)\/[^\s"'`]+/g, '$1').replace(/\s+/g, ' ').trim();
  if (!text || ACK.test(text) || /^(?:done|check|pickup|pickup is fine as it is)[\s.!]*$/i.test(text)) return '';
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
