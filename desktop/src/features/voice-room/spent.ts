export type Spent = { value: number; unit: "min" | "h" | "days" };
/** The room has one way to say how long: 41 min, 3 h, 2 days. */
export function timeSpent(minutes: number): Spent {
  if (minutes < 120) return { value: minutes, unit: "min" };
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? { value: hours, unit: "h" } : { value: Math.floor(hours / 24), unit: "days" };
}
export const spent = (minutes: number): string => { const { value, unit } = timeSpent(minutes); return `${value} ${unit}`; };
