// #17932: one record per seat holds everything that must outlive its runner. The runner is its only writer
// while it runs; a swap writes it only while no runner of that seat does. Everyone else reads it here.
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const SEAT_STATE_VERSION = 1;

const FILES = { record: "seat-state", pending: "pending", park: "park" };
const fileOf = (bus, kind, seat) => join(bus, `${FILES[kind]}-${seat}.json`);
const seatName = (persona, project) => `${persona}-${project}`;
export const seatStatePath = (bus, persona, project) => fileOf(bus, "record", seatName(persona, project));

const list = value => Array.isArray(value) ? value : [];
const finite = value => Number.isFinite(value) ? value : null;

function askFrom(raw) {
  // Before this record the question was a number with the name beside it.
  const id = Number(raw.ask?.id ?? raw.ask) || 0;
  return id ? { id, to: String(raw.ask?.to ?? raw.askTo ?? "") } : null;
}

function seenFrom(raw) {
  return list(raw.seen).filter(entry => entry && Number.isFinite(Number(entry.id)))
    .map(entry => ({ id: Number(entry.id), ts: Number(entry.ts) || 0, completedCards: entry.completedCards || [] }));
}

function parkFrom(raw) {
  if (!raw?.reason) return null;
  const { session: _session, persona: _persona, agent: _agent, project: _project, ...park } = raw;
  return park;
}

function normalize(raw) {
  return {
    v: SEAT_STATE_VERSION, persona: String(raw.persona || ""), project: String(raw.project || ""),
    agent: String(raw.agent || ""), session: String(raw.session || ""), ts: Number(raw.ts) || 0,
    cursor: finite(raw.cursor), wake: list(raw.wake), bcast: list(raw.bcast), seen: seenFrom(raw), ask: askFrom(raw),
    park: parkFrom(raw.park),
    attempts: { fails: Number(raw.attempts?.fails) || 0, retryAt: Number(raw.attempts?.retryAt) || 0, noDelivery: raw.attempts?.noDelivery === true },
    card: Number(raw.card) || 0, sid: String(raw.sid || ""), resume: raw.resume || null,
  };
}

function readJson(path) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch { return { value: null, broken: false }; }
  try {
    const value = JSON.parse(text);
    return value && !Array.isArray(value) && Object(value) === value ? { value, broken: false } : { value: null, broken: true };
  } catch { return { value: null, broken: true }; }
}

const union = (first, second) => {
  const known = new Set(first.map(m => m?.id).filter(id => id != null));
  return [...first, ...second.filter(m => !known.has(m?.id))];
};

// An old file beside the record was written later, by an older runner: converting removes it. Its position and
// question are the newer ones. Queued messages are joined, since one extra delivery beats a lost one.
function adopt(record, pending, park) {
  if (pending) {
    const old = normalize(pending);
    record.persona ||= old.persona; record.project ||= old.project; record.agent ||= old.agent;
    record.ts = Math.max(record.ts, old.ts);
    record.cursor = old.cursor ?? record.cursor;
    record.wake = union(record.wake, old.wake);
    record.bcast = union(record.bcast, old.bcast);
    record.seen = union(record.seen, old.seen);
    record.ask = old.ask;
  }
  if (park?.reason) {
    record.persona ||= String(park.persona || ""); record.project ||= String(park.project || "");
    record.agent ||= String(park.agent || ""); record.session ||= String(park.session || "");
    record.park = parkFrom(park);
  }
  return record;
}

/// The record under a "persona-project" name, or null when the seat never saved one. Reading changes nothing on disk.
export function readSeatNamed(bus, seat) {
  const [record, pending, park] = ["record", "pending", "park"].map(kind => readJson(fileOf(bus, kind, seat)).value);
  return record || pending || park ? adopt(normalize(record || {}), pending, park) : null;
}

export const readSeatState = (bus, persona, project) => readSeatNamed(bus, seatName(persona, project));

/// Every seat with a record on this machine, and the files that hold it.
export function listSeatStates(bus) {
  const seats = new Map();
  for (const file of readdirSync(bus)) {
    const seat = /^(?:seat-state|pending|park)-(.+)\.json$/.exec(file)?.[1];
    if (seat) seats.set(seat, [...(seats.get(seat) || []), file]);
  }
  return [...seats].map(([seat, files]) => ({ seat, files, state: readSeatNamed(bus, seat) })).filter(row => row.state);
}

/// What the seat holds and since when.
export function heldMail(state) {
  const messages = [...(state?.wake || []), ...(state?.bcast || [])];
  const stamps = messages.map(m => m?.ts).filter(Number.isFinite);
  return { held: messages.length, oldest: stamps.length ? Math.min(...stamps) : state?.ts || 0 };
}

/// The writer. `update` saves when something changed and throws when the disk refuses, leaving the last record whole.
export function openSeatState(bus, persona, project, who = {}) {
  const seat = seatName(persona, project), path = fileOf(bus, "record", seat);
  const old = [fileOf(bus, "pending", seat), fileOf(bus, "park", seat)];
  if (readJson(path).broken) renameSync(path, `${path}.unreadable`);
  let state = { ...(readSeatNamed(bus, seat) || normalize({})), ...who, persona, project };
  let saved = "", convert = old.some(file => existsSync(file));
  const store = {
    path,
    get state() { return state; },
    update(patch = {}) {
      state = { ...state, ...patch, v: SEAT_STATE_VERSION };
      const body = JSON.stringify({ ...state, ts: 0 });
      if (body === saved && !convert) return;
      state.ts = Date.now();
      const tmp = join(bus, `.${basename(path)}.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(state));
      renameSync(tmp, path);
      saved = body;
      // Only now is the content of the old files safe.
      if (convert) for (const file of old) rmSync(file, { force: true });
      convert = false;
    },
  };
  return store;
}
