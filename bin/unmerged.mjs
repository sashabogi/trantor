#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { resolveProject, hostId } from "../lib/project.mjs";
import { scanSeatBranches } from "../lib/unmerged.mjs";
import { signedPost } from "../hooks/lib/api.mjs";

export async function runUnmerged({ cwd = process.cwd(), project = resolveProject(cwd), json = false, session = "" } = {}) {
  const signer = session || process.env.RUNNER_SESSION || process.env.RELAY_SESSION || `${hostId()}:${project}`;
  const reports = await scanSeatBranches({ cwd, project, post: async report => {
    const result = await signedPost("/unmerged", report, { session: signer, project });
    if (!result.ok) throw new Error(result.json?.error || result.reason || `hub answered ${result.status}`);
  } });
  if (json) console.log(JSON.stringify(reports, null, 2));
  else {
    if (!reports.length) console.log("no seat branches found");
    for (const report of reports.filter(r => r.commits.length)) {
      console.log(`${report.seat}: ${report.commits.length} finished commit(s) not on main yet, on ${report.branch}`);
      for (const commit of report.commits) {
        const labels = [commit.wip && "WIP", commit.docsOnly && "docs-only"].filter(Boolean).join(", ");
        console.log(`  ${commit.sha.slice(0, 7)} ${commit.subject}${labels ? ` [${labels}]` : ""}`);
      }
    }
  }
  return reports;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--project");
  const project = at >= 0 ? args[at + 1] : "";
  if (args.includes("--help") || (at >= 0 && !project)) {
    console.log("usage: trantor unmerged [--project P] [--json]");
    process.exit(at >= 0 && !project ? 1 : 0);
  }
  try { await runUnmerged({ project: project || undefined, json: args.includes("--json") }); }
  catch (error) { console.error(`unmerged: ${error.message}`); process.exit(1); }
}
