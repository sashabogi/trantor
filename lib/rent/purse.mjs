// #19232: is there enough money at the service for this machine, and in which account? Asked before every start.
import { readName } from "./money.mjs";
import { providerOf, tooPoor } from "./providers.mjs";

/** What the machines Trantor started on this account may still use until their end. */
const keptFor = (account, machines, now) => machines.filter(machine => machine.account === account)
  .reduce((sum, { name, priceHour }) => sum + Math.max(0, (readName(name)?.deadline ?? 0) - now) * priceHour / 3_600_000, 0);

/** The name of the first account with enough money. Throws when none has, or when nobody could look. */
export async function payer({ provider, priceHour, maxMs, now, tell }) {
  const known = providerOf(provider.id);
  const [balances, machines] = await Promise.all([provider.balances(), provider.list()])
    .catch(error => { throw new Error(`What is left at ${provider.name} could not be read, so nothing is rented: ${error.message}`); });
  await tell(balances);
  const accounts = balances.map(({ name, amount }) => ({ name, amount, kept: keptFor(name, machines, now) }));
  const no = ({ amount, kept }) => tooPoor({ provider: known, amount, kept, priceHour, maxMs });
  const rich = accounts.find(account => !no(account));
  if (rich) return rich.name;
  const best = accounts.reduce((a, b) => (b.amount - b.kept > a.amount - a.kept ? b : a));
  throw new Error(`${no(best)}${accounts.length > 1 ? ` That is the fuller one of ${accounts.length} accounts, ${best.name}.` : ""}`);
}
