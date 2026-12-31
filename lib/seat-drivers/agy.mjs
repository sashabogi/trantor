import { z } from 'zod';
import { sumUsage } from './records.mjs';

const count = z.number().int().nonnegative();
const usageSchema = z.object({ input_tokens: count, output_tokens: count, cache_read_tokens: count.default(0) });
const eventSchema = z.object({ event: z.string(), conversation_id: z.string().optional(),
  init: z.object({ model: z.string().optional() }).optional(),
  step_update: z.object({ step_index: z.number().int(), state: z.string(), usage: z.unknown().optional() }).optional(),
  result: z.object({ conversation_id: z.string().optional(), status: z.string(), response: z.string().optional(), error: z.string().optional(),
    num_turns: z.number().optional(), usage: z.unknown().optional() }).optional() });
// agy reports input_tokens without cache; total input is input + cacheRead (#19209).
function usage(raw) {
  const parsed = usageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const u = parsed.data;
  return { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_tokens, cacheWrite: 0 };
}
export function agyTurn(output) {
  const events = [];
  const diagnostics = [];
  for (const line of String(output || '').split('\n')) {
    let value;
    try { value = JSON.parse(line); } catch { if (line.trim()) diagnostics.push(line); continue; }
    const parsed = eventSchema.safeParse(value);
    if (parsed.success) events.push(parsed.data);
  }
  const result = events.filter(e => e.event === 'result').at(-1)?.result;
  const steps = new Map();
  for (const e of events) {
    if (e.event === 'step_update' && e.step_update?.state === 'DONE' && e.step_update.usage) {
      steps.set(e.step_update.step_index, usage(e.step_update.usage));
    }
  }
  const counts = [...steps.values()];
  return { sessionId: result?.conversation_id || events.find(e => e.event === 'init')?.conversation_id || '',
    model: events.find(e => e.event === 'init')?.init?.model || null,
    usage: counts.length ? (counts.every(Boolean) ? sumUsage(counts) : null) : result?.num_turns === 1 ? usage(result.usage) : null,
    error: result && result.status !== 'SUCCESS' ? result.error || `agy ended with status ${result.status}` : null,
    text: [result?.response, result?.error, ...diagnostics].filter(Boolean).join('\n') };
}
export const agy = {
  name: 'agy',
  capabilities: { resume: true, picksSessionId: false, modelFlag: '--model', stepUsage: false, activity: false },
  usage: turn => agyTurn(turn.output).usage,
  stepUsage: () => null,
  model: turn => agyTurn(turn.output).model,
  sessionId: turn => agyTurn(turn.output).sessionId,
  turnError: turn => agyTurn(turn.output).error,
  resumeArgs: sid => sid ? ['--conversation', sid] : [],
};
