// One driver per agent program, one shape. A turn is { home, cwd, sid, since, until, output }, times in ms.
// usage, stepUsage and model answer null when the program's record does not say; sessionId answers "".
// resumeArgs(sid, { restored }) continues a session, and [] starts fresh. kimi alone has turnError(turn),
// because it hides the provider's error from its output.
import { agy } from "./agy.mjs";
import { claude } from "./claude.mjs";
import { codex } from "./codex.mjs";
import { dsh } from "./dsh.mjs";
import { gemini } from "./gemini.mjs";
import { kimi } from "./kimi.mjs";
import { opencode } from "./opencode.mjs";

const DRIVERS = new Map([claude, codex, kimi, opencode, dsh, gemini, agy].map((driver) => [driver.name, driver]));

/// Any name that is not a program of its own is a provider that runs inside opencode.
export const seatDriver = (name) => DRIVERS.get(name) || opencode;
