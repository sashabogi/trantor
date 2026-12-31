// Rented machines for the block, the bar, the pop-up and the Machines page (#19230). One reading per hub.
// It has no timer of its own: the beat of the machine readings moves the numbers and asks the hub again.
import { useMemo, useSyncExternalStore } from "react";
import type { HubClient } from "../../shared/api/client";
import type { ProjectRent, Rental, Rentals, RentPlace } from "../../shared/api/rentals";
import { keepSame } from "../../shared/keepSame";
import { onMachineHealthTick } from "./machineHealthStore";
import { endedByMoney, mayStillCost, type RentedMachine } from "./machinesViewModel";

const HOUR = 3_600_000, MINUTE = 60_000;
/** A hub that did not know rented machines is asked again this much later: it may have been updated. */
const ASK_OLD_HUB_MS = 5 * MINUTE;
/** So long an ended machine that somebody asked to switch off, or looked after, still says how it ended. */
const JUST_ENDED_MS = 10 * MINUTE;
/** Nobody asked for an end by the money limit, so it is told for longer. */
const MONEY_ENDED_MS = HOUR;

type Answer = { value: Rentals; at: number };
type PlacesAnswer = { value: RentPlace[] | null; at: number };

/** Time since the answer, never past the moment at which the machine is gone whatever happens. */
function since(rental: Rental, hubNow: number, passed: number): number {
  return Math.min(Math.max(0, passed), Math.max(0, rental.latestEnd - hubNow));
}

// A machine that a session rented itself never speaks, so its last sign says nothing about the time.
const hubTime = (project: ProjectRent, rental: Rental) => project.now ?? rental.lastSign + (rental.silentMs ?? 0);

type Today = { dollars: number; credits: number };
const unitOf = (rental: Rental) => (rental.unit === "credits" ? "credits" : "dollars");

function rented(rental: Rental, project: ProjectRent, today: Today, passed: number): RentedMachine {
  const unit = unitOf(rental);
  const last = rental.looks?.[rental.looks.length - 1];
  const hubNow = hubTime(project, rental), more = rental.running ? since(rental, hubNow, passed) : 0, silent = rental.silentMs ?? 0;
  return {
    id: rental.id, type: rental.gpu, project: rental.project, unit, bySession: rental.bySession === true, ownStop: rental.ownStop !== false,
    limitUsd: (unit === "credits" ? project.limit?.credits : project.limit?.day) ?? 0, todayUsd: today[unit],
    minutes: ((rental.endedAt ?? hubNow + more) - rental.startedAt) / MINUTE, spentUsd: rental.cost + more * rental.priceHour / HOUR,
    card: rental.card, title: rental.title ?? "", by: rental.by, provider: rental.provider, priceHour: rental.priceHour, latestEnd: rental.latestEnd,
    site: rental.site ?? "", silentMin: rental.running && silent > 2 * MINUTE ? Math.floor(silent / MINUTE) : null,
    stopAskedMin: rental.stopAsked ? Math.max(0, Math.floor((hubNow + more - rental.stopAsked.at) / MINUTE)) : null,
    end: rental.running ? null : { at: rental.endedAt ?? 0, confirmed: rental.confirmed, why: rental.why, checked: rental.checked ?? null, back: last && !last.off ? last : null },
  };
}

export type RentedProject = { project: string; limit: ProjectRent["limit"]; todayUsd: number; monthUsd: number; todayCredits: number; monthCredits: number };
/** A service with the age of its balance in whole minutes, so an unchanged one stays equal between two looks. */
export type Place = Omit<RentPlace, "ageMs"> & { ageMin: number | null };
export type RentedNow = { known: boolean; error: string; running: RentedMachine[];
  /** For bar, block and pop-up: what runs, what may still cost, and for a while what the money limit ended. */
  shown: RentedMachine[];
  /** For Settings: what a person said is off, for a day. The pop-up has it for some minutes in justEnded. */
  checkedToday: RentedMachine[]; justEnded: RentedMachine[]; projects: RentedProject[]; canLimit: string[];
  /** Undefined before the first answer, null on a hub that does not know the services. */
  places?: Place[] | null };
const NOTHING: RentedNow = { known: false, error: "", running: [], shown: [], checkedToday: [], justEnded: [], projects: [], canLimit: [] };

/** What the screens show at this moment: the last answer, counted on by price and time. */
export function rentedNow(answer: Answer | null, now: number, error = ""): RentedNow {
  if (!answer) return error ? { ...NOTHING, error } : NOTHING;
  const passed = now - answer.at, out: RentedNow = { known: true, error, running: [], shown: [], checkedToday: [], justEnded: [], projects: [], canLimit: answer.value.canLimit };
  const unsure: RentedMachine[] = [], overLimit: RentedMachine[] = [];
  for (const project of answer.value.projects) {
    const live = project.rentals.filter(rental => rental.running);
    const more = { dollars: 0, credits: 0 };
    for (const rental of live) more[unitOf(rental)] += since(rental, hubTime(project, rental), passed) * rental.priceHour / HOUR;
    const today = { dollars: project.spentDay + more.dollars, credits: (project.credits?.day ?? 0) + more.credits };
    out.projects.push({ project: project.project, limit: project.limit, todayUsd: today.dollars, monthUsd: project.spentMonth + more.dollars,
      todayCredits: today.credits, monthCredits: (project.credits?.month ?? 0) + more.credits });
    out.running.push(...live.map(rental => rented(rental, project, today, passed)));
    for (const rental of project.rentals.filter(row => !row.running)) {
      const machine = rented(rental, project, today, passed), ago = (project.now ?? answer.at) + passed - (rental.checked?.at ?? rental.endedAt ?? 0);
      if (rental.checked && ago < 24 * HOUR) out.checkedToday.push(machine);
      if (mayStillCost(machine)) unsure.push(machine);
      else if (endedByMoney(machine)) { if (ago < MONEY_ENDED_MS) overLimit.push(machine); }
      else if ((rental.stopAsked || rental.checked) && ago < JUST_ENDED_MS) out.justEnded.push(machine);
    }
  }
  out.shown = [...out.running, ...unsure, ...overLimit];
  return out;
}

function placesNow(answer: PlacesAnswer | undefined, now: number): Place[] | null | undefined {
  return answer?.value ? answer.value.map(({ ageMs, fresh, ...place }) => {
    const age = ageMs === null ? null : ageMs + now - answer.at;
    return { ...place, ageMin: age === null ? null : Math.floor(age / MINUTE), fresh: fresh !== false && (age ?? 0) <= HOUR };
  }) : answer && null;
}

function createStore(client: HubClient) {
  let places: PlacesAnswer | undefined;
  let answer: Answer | null = null, error = "", shown = NOTHING;
  let reading = false, again = false, alive = 0, oldHubAt = 0;
  const listeners = new Set<() => void>();
  let stops: (() => void)[] = [];
  const show = () => {
    const next = keepSame(shown, { ...rentedNow(answer, Date.now(), error), places: placesNow(places, Date.now()) });
    if (next === shown) return;
    shown = next;
    listeners.forEach(fn => fn());
  };
  const read = async () => {
    if (reading) { again = true; return; }
    reading = true;
    const run = alive;
    try {
      // A failed reading of the services leaves the last one, whose age goes on.
      const [value, services] = await Promise.all([client.rentals.read(), client.rentals.places().catch(() => undefined)]);
      if (run !== alive) return;
      answer = value && { value, at: Date.now() };
      if (services !== undefined) places = { value: services, at: Date.now() };
      oldHubAt = value ? 0 : Date.now();
      error = "";
    } catch (cause) {
      if (run === alive) error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (run === alive) {
        reading = false;
        show();
        if (again) { again = false; void read(); }
      }
    }
  };
  const tick = () => {
    show();
    if (!oldHubAt || Date.now() - oldHubAt >= ASK_OLD_HUB_MS) void read();
  };
  return {
    read,
    get: () => shown,
    subscribe(fn: () => void) {
      listeners.add(fn);
      if (listeners.size === 1) {
        stops = [onMachineHealthTick(client, tick), client.streamEvents(event => { if (event.type === "rent.changed") void read(); })];
        void read();
      }
      return () => {
        listeners.delete(fn);
        if (listeners.size) return;
        for (const stop of stops) stop();
        alive++; reading = again = false; answer = null; places = undefined; error = ""; oldHubAt = 0; shown = NOTHING;
      };
    },
  };
}

const stores = new WeakMap<HubClient, ReturnType<typeof createStore>>();
function storeFor(client: HubClient) {
  let found = stores.get(client);
  if (!found) { found = createStore(client); stores.set(client, found); }
  return found;
}

export function useRentedMachines(client: HubClient) {
  const store = useMemo(() => storeFor(client), [client]);
  const now = useSyncExternalStore(store.subscribe, store.get);
  return useMemo(() => ({
    ...now,
    stop: async (machine: RentedMachine) => { await client.rentals.stop(machine.project, machine.id); await store.read(); },
    checked: async (machine: RentedMachine, off: boolean) => { await client.rentals.checked(machine.project, machine.id, off); await store.read(); },
    setLimit: async (project: string, day: number, credits?: number) => { await client.rentals.limit(project, day, credits); await store.read(); },
  }), [now, client, store]);
}
export type RentedReading = ReturnType<typeof useRentedMachines>;
