import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { reportIfTrantorCliCompatibilityError } from "./trantorCliCompatibility";

export type CommitAuthor = { name: string; email: string };
export type ProjectSite = { name: string; url: string };
export type ConfigValue = string | number | boolean | string[] | { sites: ProjectSite[] } | CommitAuthor | null;
export type ConfigMetadata = {
  key: string;
  type: "string" | "number" | "boolean" | "string[]" | "object";
  default: ConfigValue;
  doc: string;
};
export type ConfigEntry = ConfigMetadata & { value: ConfigValue; configured: boolean };
export type ConfigList = {
  path: string;
  settings: ConfigEntry[];
  schema: ConfigMetadata[];
  seatEnvFiles: { name: string; path: string }[];
  /** Process environment/defaults of this CLI invocation; an existing seat may have overrides. */
  runnerLimits: { name: string; value: string | number; default: number; source: "process env" | "default" }[];
};
export type DenyEntry = { id: string; masked: string; value?: string };
export type DenyList = { path: string; count: number; entries: DenyEntry[] };
export type ConfigProbes = { project: string; path: string; probes: { name: string; command: string; timeoutMs: number }[] };
export type ConfigInvoke = <T>(command: string, args?: InvokeArgs) => Promise<T>;

export function createConfigApi(run: ConfigInvoke = invoke) {
  const command = async <T,>(args: string[]): Promise<T> => {
    let raw: string;
    try {
      raw = await run<string>("config_command", { args: ["--json", "--", ...args] });
    } catch (error) {
      reportIfTrantorCliCompatibilityError(error instanceof Error ? error.message : String(error));
      throw error;
    }
    // SAFETY: config_command returns the schema-backed config CLI JSON; contract tests cover each result shape.
    return JSON.parse(raw) as T;
  };
  return {
    configGet: (key: string) => command<ConfigEntry>(["get", key]),
    configSet: (key: string, value: ConfigValue) => command<ConfigEntry>(["set", key, JSON.stringify(value)]),
    configUnset: (key: string) => command<ConfigEntry>(["unset", key]),
    configList: () => command<ConfigList>(["list"]),
    configProbes: (project: string) => command<ConfigProbes>(["probes", project]),
    denyList: (reveal = false) => command<DenyList>(["deny", "list", ...(reveal ? ["--reveal"] : [])]),
    denyAdd: (entry: string) => command<DenyList>(["deny", "add", entry]),
    denyRemove: (id: string) => command<DenyList>(["deny", "remove", id]),
  };
}

export const { configGet, configSet, configUnset, configList, configProbes, denyList, denyAdd, denyRemove } = createConfigApi();
