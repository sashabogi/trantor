import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { busDir, resolveHub, resolveProject } from './project.mjs';
const status = z.object({ enabled: z.boolean() });
const statusPath = hub => join(busDir(), 'live-status', `${createHash('sha256').update(hub).digest('hex')}.json`);
export function lastLiveStatus(hub = resolveHub(resolveProject())) {
  try { return status.parse(JSON.parse(readFileSync(statusPath(hub), 'utf8'))); }
  catch { return undefined; }
}
export function rememberLiveStatus(hub, answer) {
  const parsed = status.safeParse(answer);
  if (!parsed.success) return;
  try {
    mkdirSync(join(busDir(), 'live-status'), { recursive: true });
    const path = statusPath(hub), temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(parsed.data), { mode: 0o600 }); renameSync(temporary, path);
  } catch { /* A missed brief hint must never stop the work. */ }
}
export function liveBrief(answer = lastLiveStatus()) {
  return answer?.enabled === false ? '' : 'Live: before a long render, a training run, 3D work or a series of pictures, films or sounds, start a Live item (trantor live start or relay_live) and add results as they arrive; also for a web page you build, never for text or code. Say it once; a failed Live call must never hold up the work.';
}
