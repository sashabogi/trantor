// #18236: where `trantor up` starts a seat. Pure: the caller reads the settings and knows which seats live here.
import { asString } from "./decode.mjs";
import { isLocalMachine } from "./machines.mjs";

const here = why => ({ machine: "", why });

/** The first default that is set: this project's, then the one for every project. */
export function configuredMachine(project, config) {
  const own = Object.hasOwn(config.projects ?? {}, project) ? asString(config.projects[project]?.seatMachine) : "";
  if (own) return { machine: own, setting: `projects.${project}.seatMachine` };
  return { machine: asString(config.seatMachine) || "", setting: "seatMachine" };
}

/** `machine` is "" for this machine. `asked` is --machine, `seatHere` a named seat that already lives here.
 *  `meant` is a configured machine that nobody added. */
export function seatPlacement({ asked = "", env = {}, project, config = {}, seatHere = "", isLocal = isLocalMachine }) {
  const local = machine => machine === "here" || isLocal(machine, config);
  if (asked) return local(asked) ? here("--machine names this machine") : { machine: asked, why: `--machine is ${asked}` };
  if (env.TRANTOR_UP_HERE === "1") return here("TRANTOR_UP_HERE=1 is set");
  if (seatHere) return here(`${seatHere} already belongs to this machine`);
  const { machine, setting } = configuredMachine(project, config);
  if (!machine) return here("no default machine is set");
  if (local(machine)) return here(`${setting} names this machine`);
  if (!Object.hasOwn(config.machines ?? {}, machine)) return { ...here(`${setting} names ${machine}, which is not an added machine`), meant: machine };
  return { machine, why: `${setting} is ${machine}` };
}
