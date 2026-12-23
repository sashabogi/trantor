// gemini keeps no usage or model record the runner reads; only its session id.
import { join } from "node:path";
import { geminiSessionId } from "../herdr-integration.mjs";

export const gemini = {
  name: "gemini",
  capabilities: { resume: true, picksSessionId: false, modelFlag: "-m", stepUsage: false, activity: false },
  usage: () => null,
  stepUsage: () => null,
  model: () => null,
  sessionId: (turn) => geminiSessionId(join(turn.home, ".gemini"), turn.cwd, turn.since),
  resumeArgs: (sid, { restored = false } = {}) => ["-r", restored && sid ? sid : "latest"],
};
