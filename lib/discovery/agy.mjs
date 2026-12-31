import { agyEnv } from '../agy-cli.mjs';
import { result, unknown } from './common.mjs';

export async function discover(ctx) {
  const source = 'agy models';
  const text = await ctx.command('agy', ['models'], { ...ctx, env: agyEnv(ctx.env, ctx.home), endGroup: true });
  const entries = String(text).split('\n').flatMap(line => {
    const match = /^([a-z0-9][a-z0-9._-]+)(?:\t+| {2,})\S/.exec(line.trim());
    return match ? [{ id: match[1], aliases: [] }] : [];
  });
  return entries.length ? result('agy', entries, source, ctx, 'listed', 'Listed by agy; inference and plan entitlement unverified')
    : unknown('agy', source, ctx, 'Unrecognized agy models output; no model availability assumed');
}
