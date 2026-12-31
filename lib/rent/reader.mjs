// #19232: reads what is left at each service this computer has a key for, and tells the hub the numbers, never the key.
export const READ_MS = 15 * 60_000;
/** Prices move slowly and are long to read. */
const PRICES_MS = 6 * 60 * 60_000;
const CARDS = 80;

const reason = error => String(error.message).slice(0, 300);

/** One reading of one service, or null when this computer cannot look there. */
export async function readingOf(service, withPrices = true) {
  const [balances, prices] = await Promise.allSettled([service.balances(), withPrices && service.prices ? service.prices() : []]);
  if (balances.status === "fulfilled" && !balances.value) return null;
  const failed = balances.status === "rejected" ? `the balance could not be read: ${reason(balances.reason)}` : prices.status === "rejected" ? `the prices could not be read: ${reason(prices.reason)}` : "";
  return { provider: service.id, ...(balances.status === "fulfilled" && { accounts: balances.value }),
    ...(prices.value?.length && { prices: prices.value.sort((a, b) => a.hour - b.hour).slice(0, CARDS) }), ...(failed && { error: failed.slice(0, 300) }) };
}

/** For the heartbeat: at most every 15 minutes, one at a time. One service that fails does not hide the others. */
export function balanceReader({ readers, say, everyMs = READ_MS, now = Date.now, report = console.error }) {
  let last = -Infinity, pricedAt = -Infinity, busy = false;
  return async () => {
    if (busy || now() - last < everyMs) return;
    busy = true;
    last = now();
    const withPrices = last - pricedAt >= PRICES_MS;
    if (withPrices) pricedAt = last;
    try {
      await Promise.all(readers().map(async service => {
        const reading = await readingOf(service, withPrices);
        if (reading) await say(reading);
      }));
    } catch (error) { report(`balances of the rental services could not be read: ${error.message}`); }
    finally { busy = false; }
  };
}
