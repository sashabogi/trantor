// The quiet last line of the Machines block (#19232): where we can rent and what is left there.
import { Fragment } from "react";
import { formatAmount, formatShortUsd } from "../../features/fleet/machinesViewModel";
import type { Place } from "../../features/fleet/rentedMachines";

/** From this age on, a balance is shown with it. */
export const OLD_MIN = 60;

// A one-shot note from the line to the part of the settings it opens, so that part comes into view.
let asked = false;
export function askForPlaces(): void { asked = true; }
export function takePlacesRequest(): boolean {
  const was = asked;
  asked = false;
  return was;
}

export function ageOf(minutes: number): string {
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} days`;
}

export function RentPlacesLine({ places, onOpen }: { places: readonly Place[]; onOpen: () => void }) {
  const known = places.flatMap(place => (place.kind === "machine" && place.amount !== null ? [{ ...place, amount: place.amount }] : []));
  return <button type="button" data-rent-places-line title="Where we can rent" onClick={onOpen}
    className="w-full shrink-0 border-0 border-t border-[var(--v2-edge-soft)] bg-transparent px-3 py-1.5 text-left text-v2-small text-[var(--v2-muted)] hover:bg-[var(--v2-row-hover)] hover:text-[var(--v2-text)]">
    {known.length ? "Can rent: " : "Can rent: no account connected"}
    {known.map((place, index) => {
      const old = (place.ageMin ?? 0) > OLD_MIN, poor = place.state === "needs money";
      return <Fragment key={place.id}>{index > 0 && ", "}<span className="whitespace-nowrap tabular-nums" data-poor={poor || undefined} style={poor ? { color: "var(--v2-warn)" } : undefined}>
        {place.short} {place.unit === "dollars" ? formatShortUsd(place.amount) : formatAmount(place.amount, place.unit).replace("compute units", "units")}
        {poor && ", too little"}{old && ` (${ageOf(place.ageMin ?? 0)} old)`}
      </span></Fragment>;
    })}
  </button>;
}
