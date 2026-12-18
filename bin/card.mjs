#!/usr/bin/env node
import { parseArgs } from "node:util";
import { hostId, resolveHub, resolveProject } from "../lib/project.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { where: { type: "string" }, sha: { type: "string" }, note: { type: "string" } },
  });
  const [command, card] = positionals;
  const id = Number(card);
  if (command !== "live" || positionals.length !== 2 || !/^\d+$/.test(card) || !Number.isSafeInteger(id) || id < 1) {
    throw new Error("Expected live <id>. See trantor card --help.");
  }
  const where = values.where?.trim();
  const { sha, note } = values;
  if (!where || where.length > 500) throw new Error("--where requires a deployment location (1–500 characters)");
  if (!/^[a-f0-9]{7,64}$/i.test(sha ?? "")) throw new Error("--sha requires 7–64 hexadecimal digits");
  if (note?.length > 2000) throw new Error("--note exceeds 2000 characters");

  const project = resolveProject();
  const by = process.env.RELAY_SESSION || `${process.env.RELAY_AGENT || hostId()}:${project}`;
  const response = await sfetchJson(`${resolveHub(project)}/task/update`, {
    name: by, payload: { id, project, by, live: { where, sha }, note }, signal: AbortSignal.timeout(15000),
  });
  const { task, error } = await response.json();
  if (!response.ok || error) throw new Error(error || `Hub HTTP ${response.status}`);
  if (!task?.live?.at || task.live.where !== where || task.live.sha !== sha) {
    throw new Error("Hub did not confirm deployment verification.");
  }
  console.log(`card #${id} live at ${where} (${sha})`);
} catch (error) {
  console.error(`trantor card: ${error.message}`);
  process.exitCode = 1;
}
