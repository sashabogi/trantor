import { invoke } from "@tauri-apps/api/core";
import { reportIfTrantorCliCompatibilityError } from "../../shared/api/trantorCliCompatibility";
import type { KnownProject, MachineShow } from "./pageModel";

export type Machine = { label: string; name: string; ssh: string; device?: string; versions?: string; available?: boolean; reason?: string };
export type MachineRemoval = { command?: string; accountCreated?: boolean };
export type TailnetDevice = { id: string; host: string; ssh: string; dns?: string; sshConfigHost?: string; online: boolean; os: string };
export async function machineCommand<T>(args: string[]): Promise<T> {
  let raw: string;
  try {
    raw = await invoke<string>("machine_cli", { args: ["machine", ...args, "--json"] });
  } catch (error) {
    reportIfTrantorCliCompatibilityError(error instanceof Error ? error.message : String(error));
    throw error;
  }
  // SAFETY: the installed machine CLI owns this JSON response contract; failed probes are errors.
  const result = JSON.parse(raw) as T & { ok: boolean; reason?: string };
  if (!result.ok) throw new Error(result.reason || "Machine command failed.");
  return result;
}
export const machineApi = {
  list: () => machineCommand<{ machines: Machine[]; local: string }>(["list"]),
  tailnet: () => machineCommand<{ devices: TailnetDevice[] }>(["list", "--tailnet"]),
  add: (name: string, ssh: string, device: string) => machineCommand<Machine>(["add", "--name", name, "--ssh", ssh, "--device", device]),
  remove: (label: string) => machineCommand<MachineRemoval>(["remove", label]),
  show: (label: string) => machineCommand<MachineShow>(["show", label]),
  projects: (label: string) => machineCommand<{ projects: KnownProject[] }>(["projects", "--for", label]),
  rename: (label: string, name: string) => machineCommand<{ label: string; name: string }>(["rename", label, "--name", name]),
  placements: (project: string) => machineCommand<{ machines: Machine[]; local: string }>(["list", "--placement", "--project", project]),
};
