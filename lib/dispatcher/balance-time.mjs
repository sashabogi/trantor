import { z } from 'zod';

const numeric = z.union([z.number().finite(), z.string().regex(/^\d+(?:\.\d+)?$/)]);
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/);

export function balanceResetMs(value, observedAtMs) {
  const number = numeric.safeParse(value);
  if (number.success) {
    const raw = Number(number.data);
    // Contemporary provider epochs arrive in both seconds and milliseconds; synthetic clocks keep their unit.
    const ms = raw > 0 && raw < 1e12 && observedAtMs >= 1e12 ? raw * 1000 : raw;
    return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
  }
  const date = iso.safeParse(value);
  const ms = date.success ? Date.parse(date.data) : NaN;
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}
