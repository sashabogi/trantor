// Settings, Machines, the part "Where we can rent" (#19232): every service, always, with what is left there.
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { HubClient } from "../../../shared/api/client";
import { formatAmount } from "../../../features/fleet/machinesViewModel";
import { useRentedMachines, type Place } from "../../../features/fleet/rentedMachines";
import { Icon } from "../../ui/Icon";
import { ageOf, OLD_MIN, takePlacesRequest } from "../../ui/RentPlacesLine";
import { Section } from "../../ui/Section";

const STATE = {
  ready: { text: "Ready", color: "var(--v2-ok)" },
  "needs money": { text: "Needs money", color: "var(--v2-warn)" },
  "not readable": { text: "Balance can't be read", color: "var(--v2-warn)" },
  "no account": { text: "No account connected", color: "var(--v2-muted)" },
} satisfies { [state in Place["state"]]: { text: string; color: string } };

/** Ready only by a balance that was read lately: a start relies on it. */
function stateOf(place: Place) {
  if (place.state !== "ready" || place.fresh) return STATE[place.state];
  return { text: (place.ageMin ?? 0) > OLD_MIN ? "Balance is old" : "Balance could not be read again", color: "var(--v2-warn)" };
}

function readText(place: Place, minutes: number): string {
  if (!place.byHand) return minutes > OLD_MIN ? `${ageOf(minutes)} old` : `read ${ageOf(minutes)} ago`;
  const day = new Date(Date.now() - minutes * 60_000);
  return `entered by hand on ${day.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`;
}

function priceText(place: Place): string {
  if (place.cheapest) return `From ${formatAmount(place.cheapest.hour, place.unit)} an hour (${place.cheapest.gpu})`;
  return place.id === "colab" ? "Google names no price per card" : "Prices not read yet";
}

function PlaceRow({ place }: { place: Place }) {
  const [open, setOpen] = useState(false);
  const state = stateOf(place);
  if (place.kind === "models") return <li data-rent-place={place.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-v2-body text-[var(--v2-muted)]">
    <strong className="text-v2-base text-[var(--v2-text)]">{place.name}</strong>
    <span className="flex-1">For models, not a machine.</span>
    <span>{state.text}</span>
  </li>;
  return <li data-rent-place={place.id} data-state={place.state} className="flex flex-col gap-1 border-b border-[var(--v2-edge)] py-2.5 text-v2-body">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <strong className="text-v2-base text-[var(--v2-text)]">{place.name}</strong>
      <span className="flex-1" style={{ color: state.color }}>{state.text}</span>
      {place.amount !== null && <span className="text-right tabular-nums">
        <span style={{ color: place.state === "needs money" ? "var(--v2-warn)" : "var(--v2-text)" }}>{formatAmount(place.amount, place.unit)}</span>
        <span style={{ color: (place.ageMin ?? 0) > OLD_MIN ? "var(--v2-warn)" : "var(--v2-muted)" }}>{` ${readText(place, place.ageMin ?? 0)}`}</span>
      </span>}
    </div>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-v2-small text-[var(--v2-muted)]">
      {place.prices.length > 1
        ? <button type="button" aria-expanded={open} aria-label={`Prices at ${place.name}`} onClick={() => setOpen(!open)}
          className="flex items-center gap-1 border-0 bg-transparent p-0 text-v2-small text-[var(--v2-muted)] tabular-nums hover:text-[var(--v2-text)]">
          <Icon icon={open ? ChevronDown : ChevronRight} size={12} aria-hidden />{priceText(place)}
        </button>
        : <span className="tabular-nums">{priceText(place)}</span>}
      {place.accounts.length > 1 && <span className="tabular-nums">{place.accounts.map(account => `${account.name} ${formatAmount(account.amount, place.unit)}`).join(", ")}</span>}
      {!place.start && <span>{place.id === "colab" ? "Started by hand in Colab" : "Started by a Claude session with its connector"}</span>}
    </div>
    {place.state === "needs money" && <span className="text-v2-small text-[var(--v2-warn)]">{`Not enough for one hour of the cheapest card. Add money at ${place.site}.`}</span>}
    {place.error && <span className="text-v2-small text-[var(--v2-warn)] [overflow-wrap:anywhere]">{`Last try: ${place.error}`}</span>}
    {open && <ul aria-label={`Cards at ${place.name}`} className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-x-6 gap-y-0.5 p-0 pt-1 text-v2-small">
      {place.prices.map(price => <li key={price.gpu} className="flex justify-between gap-3 tabular-nums">
        <span className="min-w-0 truncate text-[var(--v2-muted)]">{price.gpu}</span><span className="shrink-0 text-[var(--v2-text)]">{formatAmount(price.hour, place.unit)}</span>
      </li>)}
    </ul>}
  </li>;
}

export function RentPlaces({ client }: { client: HubClient }) {
  const { places, error } = useRentedMachines(client);
  const part = useRef<HTMLDivElement | null>(null), listed = !!places;
  useEffect(() => { if (listed && takePlacesRequest()) part.current?.scrollIntoView({ block: "center" }); }, [listed]);
  return <Section title="Where we can rent" sub="What is left at each service, and what a machine costs there by the hour.">
    <div ref={part} data-rent-places className="flex flex-col gap-3">
      {places === null && <p className="m-0 text-v2-body text-[var(--v2-muted)]">This hub has to be updated before it can say what is left.</p>}
      {places === undefined && <p role="status" className="m-0 text-v2-body text-[var(--v2-muted)]">{error ? "The hub does not answer." : "Reading balances…"}</p>}
      {places && <ul aria-label="Where we can rent" className="m-0 list-none p-0">{places.map(place => <PlaceRow key={place.id} place={place} />)}</ul>}
      {places && <p className="m-0 text-v2-small text-[var(--v2-muted)]">The computer that has the key reads the balance every 15 minutes and before each start. A start without enough money is refused before anything costs.</p>}
    </div>
  </Section>;
}
