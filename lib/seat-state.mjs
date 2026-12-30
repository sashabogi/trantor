// #17932: one record per seat holds everything that must outlive its runner. The runner is its only writer
// while it runs; a swap writes it only while no runner of that seat does. Everyone else reads it here.
// Beside it stay the pending and park files of 0.18.253 and older, so that going back loses nothing. They and
// adopt() may go in 0.20.0, when nobody goes back that far any more.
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
    .map(entry => {
      const seen = { id: Number(entry.id), ts: Number(entry.ts) || 0, completedCards: entry.completedCards || [] };
      if (entry.handled === true) seen.handled = true;
      return seen;
    });
}

function parkFrom(raw) {
  if (!raw?.reason) return null;
  const { session: _session, persona: _persona, agent: _agent, project: _project, copy: _copy, ...park } = raw;
  return park;
}

function normalize(raw) {
  return {
    v: SEAT_STATE_VERSION, persona: String(raw.persona || ""), project: String(raw.project || ""),
    agent: String(raw.agent || ""), session: String(raw.session || ""), ts: Number(raw.ts) || 0,
    cursor: finite(raw.cursor), wake: list(raw.wake), bcast: list(raw.bcast), seen: seenFrom(raw), ask: askFrom(raw),
    park: parkFrom(raw.park),
    attempts: { fails: Number(raw.attempts?.fails) || 0, retryAt: Number(raw.attempts?.retryAt) || 0, noDelivery: raw.attempts?.noDelivery === true },
    card: Number(raw.card) || 0, sid: String(raw.sid || ""), holds: list(raw.holds), resume: raw.resume || null, emptied: raw.emptied === true, startId: Number(raw.startId) || 0,
  };
}

function readJson(path) {
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { return { value: null, broken: error.code !== "ENOENT" }; }
  try {
    const value = JSON.parse(text);
    return value && !Array.isArray(value) && Object(value) === value ? { value, broken: false } : { value: null, broken: true };
  } catch { return { value: null, broken: true }; }
}

/// A record from a later release holds fields this one would drop, so nobody may write over it.
export class NewerSeatState extends Error {
  constructor(path, version) {
    super(`${path} was written by a newer Trantor (record version ${version}, this one knows ${SEAT_STATE_VERSION})`);
    this.version = version;
  }
}

const EMPTY = { cursor: null, wake: [], bcast: [], seen: [], ask: null, park: null, attempts: {}, card: 0, sid: "", resume: null, emptied: false };

// Files this module wrote say `copy`; an older runner never writes that word. So a file without it is newer than the
// record, and a missing one means that runner emptied the queue. It started from the copy, so what it left counts alone.
function adopt(record, pending, park) {
  const emptied = !!record?.copied && !pending.value && !pending.broken;
  const older = pending.value && !(pending.value.copy && record) ? pending.value : null;
  const state = normalize(older ? { ...record, ...EMPTY, ...older } : emptied ? { ...record, ...EMPTY, cursor: record.cursor, emptied: true } : record || {});
  const oldPark = park.value && !(park.value.copy && record) ? park.value : null;
  if (oldPark) {
    for (const key of ["persona", "project", "agent", "session"]) state[key] ||= String(oldPark[key] || "");
    state.park = parkFrom(oldPark);
  }
  return state;
}

function load(bus, seat, { persona = "", project = "" } = {}) {
  const [record, pending, park] = ["record", "pending", "park"].map(kind => readJson(fileOf(bus, kind, seat)));
  const { value } = record;
  const newer = Number(value?.v) > SEAT_STATE_VERSION ? value.v : 0;
  const foreign = !!persona && !!value?.persona && (value.persona !== persona || value.project !== project);
  const damaged = record.broken || foreign;
  const usable = damaged || newer ? null : value;
  return { newer, damaged, found: !!(usable || pending.value || park.value), state: adopt(usable, pending, park) };
}

/// The record under a "persona-project" name, or null when the seat never saved one. Reading changes nothing on disk.
export function readSeatNamed(bus, seat) {
  const { found, state } = load(bus, seat);
  return found ? state : null;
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

function setAside(path) {
  let to = `${path}.unreadable`;
  for (let n = 2; existsSync(to); n++) to = `${path}.unreadable-${n}`;
  renameSync(path, to);
  return to;
}

/// The writer. `update` saves when something changed and throws when the disk refuses, leaving the last record whole.
/// `damaged`: where an unreadable record went. In the state, `emptied` says that an older runner went on from this
/// position and finished its queue; it stays until the runner has polled past that, so a kill at the start keeps it.
/// `startId` is the bus message of the last start that got that far.
export function openSeatState(bus, persona, project, who = {}) {
  const seat = seatName(persona, project), path = fileOf(bus, "record", seat);
  const loaded = load(bus, seat, { persona, project });
  if (loaded.newer) throw new NewerSeatState(path, loaded.newer);
  const damaged = loaded.damaged ? setAside(path) : "";
  let state = { ...loaded.state, ...who, persona, project };
  let saved = "";
  const put = (kind, value) => {
    const file = fileOf(bus, kind, seat), tmp = join(bus, `.${basename(file)}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, file);
  };
  return {
    path, damaged,
    get state() { return state; },
    update(patch = {}) {
      state = { ...state, ...patch, v: SEAT_STATE_VERSION };
      const body = JSON.stringify({ ...state, ts: 0 });
      if (body === saved) return;
      state.ts = Date.now();
      const { agent, session, ts, cursor, wake, bcast, seen, ask, park } = state;
      const record = { ...state, copied: true };
      // The copies go first: until the record follows, it still counts and the step is only done again. But the missing
      // copy is all that tells of an emptied queue until the record says so.
      if (!saved && state.emptied) put("record", record);
      put("pending", { copy: true, persona, agent, project, ts, cursor, wake, bcast, seen, ask: ask?.id || 0, askTo: ask?.to || "" });
      if (park) put("park", { copy: true, session, persona, agent, project, ...park });
      else rmSync(fileOf(bus, "park", seat), { force: true });
      put("record", record);
      saved = body;
    },
  };
}
