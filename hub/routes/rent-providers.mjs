// #19232: what is left at each rental service, as last read by a computer with the key. The hub has no key and never sees one.
import { z } from "zod";
import { FRESH_MS, PROVIDERS, providerOf, shownProvider, tooPoor } from "../../lib/rent/providers.mjs";

const name = z.string().trim().max(40), amount = z.number().finite().min(-1_000_000).max(1_000_000);
const READING = z.object({
  provider: name.refine(word => providerOf(word), "is not a service Trantor knows"),
  machine: z.string().trim().max(80).optional(),
  accounts: z.array(z.strictObject({ name, amount })).min(1).max(8).optional(),
  prices: z.array(z.strictObject({ gpu: name.min(1), hour: z.number().finite().positive().max(10_000) })).max(80).optional(),
  error: z.string().trim().max(300).optional(),
  byHand: z.boolean().optional(),
}).refine(reading => reading.accounts || reading.prices || reading.error, "says nothing");

/** A failed reading keeps the last balance and its time: an old number with its age says more than none. */
export function takeReading(state, given, by, now) {
  const parsed = READING.safeParse(given);
  if (!parsed.success) throw Object.assign(new Error(`invalid ${parsed.error.issues[0].path.join(".") || "reading"}: ${parsed.error.issues[0].message}`), { status: 400 });
  const { provider, machine, accounts, prices, error = "", byHand = false } = parsed.data, { id } = providerOf(provider);
  state.rentProviders = { ...state.rentProviders, [id]: { ...state.rentProviders?.[id], error,
    // Only the balance counts here: a price list that came says nothing about what is left.
    ...(accounts ? { unread: false } : error && { unread: true }),
    ...(accounts && { accounts, at: now, by: machine || by, byHand }), ...(prices?.length && { prices, pricesAt: now }) } };
}

export const shownProviders = (state, now) => PROVIDERS.map(provider => shownProvider(provider, state.rentProviders?.[provider.id], now));

/** Why the balance does not allow this start, or "". A service only a session can rent at needs a balance that is not old. */
export function balanceRefusal({ state, provider, kept, priceHour, maxMs, now }) {
  const { amount, ageMs, accounts, name: service } = shownProvider(provider, state.rentProviders?.[provider.id], now), known = amount !== null && ageMs <= FRESH_MS;
  // With several accounts nobody here knows which one pays for the running machines. The command does, and it looked.
  if (known) return tooPoor({ provider, amount: Math.max(...accounts.map(account => account.amount)), kept: accounts.length === 1 ? kept : 0, priceHour, maxMs });
  if (provider.start) return ""; // the command asked the service itself a moment ago
  return `Nobody has read what is left at ${service} in the last hour, so nothing is rented. Read it there and say it: trantor rent balance ${provider.id} <amount>`;
}
