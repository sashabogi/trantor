// #17932: suites name a seat by the file an older runner used; what they read is the seat's one record.
import { basename, dirname } from "node:path";
import { readSeatNamed } from "../../lib/seat-state.mjs";

const record = path => readSeatNamed(dirname(path), /^(?:pending|park)-(.+)\.json$/.exec(basename(path))[1]);

/// What the seat still owes or waits for, null when that is nothing.
export function owed(path) {
  const state = record(path);
  if (!state || !(state.wake.length || state.bcast.length || state.seen.length || state.ask)) return null;
  return { ...state, ask: state.ask?.id || 0, askTo: state.ask?.to || "" };
}
export const owes = path => owed(path) !== null;
export const parkOf = path => record(path)?.park || null;
/// The seat will not wake for this message again: it is noted as read, or the saved position is past it and it is not queued.
export function consumed(path, id) {
  const state = record(path);
  return !!state && (state.seen.some(entry => entry.id === id) || (state.cursor >= id && !state.wake.some(m => m.id === id)));
}
