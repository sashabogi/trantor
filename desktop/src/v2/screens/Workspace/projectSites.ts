import { readFile } from "../../../features/code/fileApi";
import type { JsonValue } from "../../../shared/api/client";
import { configGet, configSet, type ProjectSite } from "../../../shared/api/config";
export type { ProjectSite };
export const sitesKey = (project: string) => `projects.${project}.sites`;
export async function loadProjectSites(project: string): Promise<ProjectSite[]> {
  const entry = await configGet(sitesKey(project));
  // SAFETY: projects.<project>.sites is validated by the config schema before it reaches the desktop.
  return (entry.value as { sites: ProjectSite[] }).sites;
}
export const saveProjectSites = (project: string, sites: ProjectSite[]) => configSet(sitesKey(project), { sites });
export function sitesFailure(error: Error | string, action: "load" | "save"): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/unknown config key:\s*projects\..+\.sites\b/i.test(message)) return "Update the Trantor CLI to use Sites";
  return `Could not ${action} sites: ${message}`;
}
export function siteAddress(address: string): string {
  const url = new URL(address.includes("://") ? address : `https://${address}`);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Use an http or https address.");
  return url.href;
}

export async function suggestedProjectSite(project: string): Promise<ProjectSite | null> {
  try {
    const file = await readFile(project, "package.json");
    const pkg: JsonValue = JSON.parse(file.text);
    if (!pkg || !(pkg instanceof Object) || Array.isArray(pkg)) return null;
    const address = pkg.homepage ?? pkg.url;
    // SAFETY: a package file is untrusted JSON; only an explicit HTTP URL can be suggested.
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    if (typeof address !== "string" || !/^https?:\/\//.test(address)) return null;
    return { name: "Production", url: siteAddress(address) };
  } catch { return null; }
}
