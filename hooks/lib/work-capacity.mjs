import { signedGet, relayUrl } from './api.mjs';
import { readConfig, busDirFor } from '../../lib/project.mjs';
import { localMachineIds } from '../../lib/kimi-auth.mjs';
import { defaultOs, healthPayload } from '../../lib/machine-health.mjs';
import { CAPACITY_FRESH_MS, readWorkCapacity } from '../../lib/work-capacity-cache.mjs';

export async function workCapacity(project, { config = readConfig(), bus = busDirFor(), hub = relayUrl(project),
  get = signedGet, os = defaultOs, now = Date.now(), live = true } = {}) {
  const localNames = localMachineIds({ config, env: process.env, busDir: bus });
  // Avoid slow macOS subprocess probes in a time-limited hook. Missing pressure stays unknown.
  const localOs = { ...os, guardian: undefined, swap: undefined };
  if (os === defaultOs && process.platform === 'darwin') localOs.memAvailable = undefined;
  const localHealth = healthPayload(localOs, localNames[0] || 'this-machine', () => now);
  const options = { config, project, localPlatform: process.platform, localNames, localHealth, now };
  const cached = readWorkCapacity(bus, project, hub);
  if (cached && now - cached.at <= CAPACITY_FRESH_MS) {
    return { capacity: cached.capacity, options: { ...options, capacityAt: cached.at } };
  }
  if (live) try {
    const response = await get(`${hub}/capacity?project=${encodeURIComponent(project)}`, { timeoutMs: 250, project });
    if (response.ok) return { capacity: response.json, options };
  } catch {}
  if (cached) Object.assign(options, { capacityAt: cached.at, capacityStale: true });
  return { capacity: cached?.capacity || null, options };
}
