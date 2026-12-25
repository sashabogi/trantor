// Which machine a new seat starts on when nobody names one (#18236). The CLI decides; the app shows it.
import { configGet, type ConfigEntry } from "../../shared/api/config";

export const HERE = "here";
export const SEAT_MACHINE = "seatMachine";
export const projectSeatMachine = (project: string) => `projects.${project}.${SEAT_MACHINE}`;

/** `pass` is set only for a choice an older app kept to itself: the CLI does not know it. */
export type DefaultSeatMachine = { machine: string; pass?: string };

export async function defaultSeatMachine(project: string, olderChoice: string, read: (key: string) => Promise<ConfigEntry> = configGet): Promise<DefaultSeatMachine> {
  const own = await read(projectSeatMachine(project));
  if (own.value) return { machine: String(own.value) };
  const shared = await read(SEAT_MACHINE);
  if (shared.value) return { machine: String(shared.value) };
  return olderChoice ? { machine: olderChoice, pass: olderChoice } : { machine: "" };
}

/** The CLI's fallbackReason is "<agent> (<why>)" from the other machine, or names a machine nobody added. */
export function fallbackSentence(seat: string, reason: string): string {
  const unknown = /seatMachine names (\S+), which is not an added machine$/.exec(reason);
  if (unknown) return `${seat} started on this machine: the default machine ${unknown[1]} has not been added in Settings, Machines.`;
  const why = (/^\S+ \((.*)\)$/s.exec(reason)?.[1] ?? reason).replace(/ on this machine\b/g, " there").replace(/\.$/, "");
  return `${seat} started on this machine and not on the default machine: ${why}.`;
}
