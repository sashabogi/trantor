#!/usr/bin/env node
// trantor capture approve <card> [--json] — release a Capture ticket that is waiting for the
// owner's approval in an ASK project (#16685). Until then the hub lets nothing assign or move it.
import { resolveHub } from "../lib/project.mjs";
import { resolveOwnerIdentity } from "../lib/identity.mjs";
import { hubClient, intakeHub } from "../lib/capture/hub-client.mjs";

const USAGE = "Usage: trantor capture approve <card> [--project <name>] [--json]";
const args = process.argv.slice(2);
const json = args.includes("--json");
let output;
try {
  const at = args.indexOf("--project");
  const project = at >= 0 ? args[at + 1] : null;
  const positional = args.filter((arg, i) => !arg.startsWith("--") && (at < 0 || i !== at + 1));
  const [command, card] = positional;
  const id = Number(String(card ?? "").replace(/^#/, ""));
  if (command !== "approve" || positional.length !== 2 || !Number.isInteger(id) || id <= 0) throw new Error(USAGE);
  // A card id alone names no project, so the default hub answers unless --project pins another.
  const hub = project ? resolveHub(project).replace(/\/+$/, "") : intakeHub();
  const { request, sender } = await hubClient(hub, () => resolveOwnerIdentity(hub));
  output = await request("/capture/approve", { id, by: sender });
} catch (error) {
  output = { ok: false, error: error.message };
  process.exitCode = 1;
}
if (json) console.log(JSON.stringify(output));
else if (output.ok) console.log(`✓ card #${output.card} in ${output.project} ${output.already ? "was already approved" : "approved"}; it can be assigned now`);
else console.error(`trantor capture: ${output.error}`);
