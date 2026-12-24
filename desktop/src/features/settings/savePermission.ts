import { invoke } from "@tauri-apps/api/core";

const said = (e: Error | string) => (e instanceof Error ? e.message : String(e));

/** The setting reached the disk; only reading it back failed (settings.rs, autonomy_set). */
export const wasSaved = (e: Error | string) => said(e).includes(" was saved as ");

/** A permission is two settings, saved one after the other. An error names what was saved. */
export async function savePermission(project: string, harness: string, baton: string): Promise<string> {
  const set = (dial: string, value: string) => invoke<string>("autonomy_set", { project, dial, value });
  await set("harness", harness).catch(e => {
    if (!wasSaved(e)) throw new Error(`Permission not changed: ${said(e)}`);
  });
  return set("baton", baton).catch(e => {
    if (wasSaved(e)) throw new Error(`Permission saved, but it could not be read again: ${said(e)}`);
    const now = harness === "bypass" ? "Act without asking" : "Ask before acting";
    throw new Error(`Permission saved as ${now}, but the setting for handoffs was not changed: ${said(e)}`);
  });
}
