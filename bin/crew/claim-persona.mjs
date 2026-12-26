import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allocatePersona } from "../../lib/persona.mjs";
import { claimSeatIdentity } from "../../lib/enroll.mjs";

// Leave room within the service's 40 requests per ten minutes for other starts in this account.
export const CLAIM_LIMIT = 10;

export function releasePersona(options, persona) {
  if (!options.dry) rmSync(join(options.dir, "personas", encodeURIComponent(options.project), `${persona}.json`), { force: true });
}

export async function claimPersona({ hub, invite, log = console.log, ...options }) {
  if (options.dry) return allocatePersona(options);
  const folder = join(options.dir, "held-personas", encodeURIComponent(hub), encodeURIComponent(options.project));
  const held = existsSync(folder) ? readdirSync(folder).filter(file => file.endsWith(".json")).map(file => file.slice(0, -5)) : [];
  const occupied = [...options.occupied || [], ...held.filter(name => name !== options.name)];
  const skipped = options.name ? [] : held.filter(name => name === options.agent || name.startsWith(`${options.agent}-`));
  for (let attempt = 0; attempt < CLAIM_LIMIT; attempt++) {
    const seat = allocatePersona({ ...options, occupied });
    let result;
    try { result = await claimSeatIdentity(hub, `${seat.persona}:${options.project}`, options.project, { invite }); }
    catch (error) {
      releasePersona(options, seat.persona);
      throw error;
    }
    if (result.ok) {
      rmSync(join(folder, `${seat.persona}.json`), { force: true });
      if (skipped.length) log(`[crew] ${skipped.join(", ")} held by another key; using ${seat.persona}.`);
      return seat;
    }
    releasePersona(options, seat.persona);
    if (result.reason !== "name-held") throw new Error(`Cannot start ${seat.persona}: ${result.reason}.`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${seat.persona}.json`), "{}", { mode: 0o600 });
    if (options.name) throw new Error(`Cannot start ${seat.persona}: another key holds this name (name-held).`);
    skipped.push(seat.persona);
    occupied.push(seat.persona);
  }
  throw new Error(`Cannot start ${options.agent}: ${CLAIM_LIMIT} names are held by other keys; the name search limit was reached. No seat was launched.`);
}
