import { readFileSync } from 'node:fs';
import { isMain } from './is-main.mjs';
export const SERVICE_CATALOG = Object.freeze(JSON.parse(readFileSync(new URL('../engine/services.json', import.meta.url), 'utf8')));
export function serviceSpec(id) {
  const spec = SERVICE_CATALOG.find(row => row.id === id);
  if (!spec) throw new Error(`Unknown Trantor service: ${id}`);
  return spec;
}
if (isMain(import.meta.url)) {
  const [id, field] = process.argv.slice(2);
  const value = serviceSpec(id)[field];
  if (typeof value !== 'string' && !Array.isArray(value)) throw new Error('Unknown service field');
  console.log(Array.isArray(value) ? value.join('\n') : value);
}
