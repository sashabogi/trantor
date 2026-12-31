import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CAPACITY_FRESH_MS = 15 * 60_000;
const pathFor = (bus, project) => join(bus, `work-capacity-${encodeURIComponent(project)}.json`);
export function readWorkCapacity(bus, project, hub) {
  try {
    const record = JSON.parse(readFileSync(pathFor(bus, project), 'utf8'));
    if (record.project !== project || record.hub !== hub || !Number.isFinite(record.at) || record.at > Date.now() || !record.capacity || !Array.isArray(record.capacity.machines)) return null;
    return record;
  } catch { return null; }
}
export function writeWorkCapacity(bus, project, hub, capacity, at = Date.now()) {
  if (!capacity || !Array.isArray(capacity.machines)) return;
  mkdirSync(bus, { recursive: true });
  const path = pathFor(bus, project), temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ project, hub, at, capacity }), { mode: 0o600 });
  renameSync(temp, path);
}
