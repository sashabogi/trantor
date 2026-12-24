import { shellQuote } from "../bin/crew/core.mjs";
import { readSeatState } from "./seat-state.mjs";

export function reviveCommand(persona, agent, machine = "") {
  return ["trantor", "up", ...(machine ? ["--machine", machine] : []), "--as", persona, agent].map(shellQuote).join(" ");
}

export function normalizeUpSeat(options) {
  let persona = options.persona;
  const specs = options.specs.map(spec => {
    const [name, ...model] = spec.split(":");
    const match = /^(.*)-[0-9]+$/.exec(name);
    if (!match) return spec;
    if (options.specs.length !== 1) throw new Error("Revive numbered seats one at a time with trantor up <seat>.");
    if (options.persona && options.persona !== name) throw new Error(`Seat ${name} conflicts with --as ${options.persona}`);
    persona = name;
    return [match[1], ...model].join(":");
  });
  return { ...options, specs, persona };
}

export function parkedSeat(dir, project, persona, now = Date.now()) {
  if (!persona) return false;
  const seat = readSeatState(dir, persona, project);
  return !!seat?.park && seat.persona === persona && seat.project === project && seat.park.until > now;
}

// Release exec used to retain MAX_SAFE_INTEGER without retaining the park that owned it.
// A runner restart clears unbounded parks, including OOM; finite backoff remains paced.
export function restartRetryAt(retryAt) {
  return retryAt >= Number.MAX_SAFE_INTEGER / 2 ? 0 : retryAt || 0;
}
