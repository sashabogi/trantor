import { copyFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createBrowserClient } from "./browser-client.mjs";

export function parseScreenshotArgs(argv) {
  const options = {};
  const flags = new Set(["--window", "--project", "--out"]);
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1];
    if (!flags.has(flag) || !value || value.startsWith("--")) {
      throw new Error("usage: trantor app screenshot [--window main|popout] [--project name] [--out file.png]");
    }
    const key = flag.slice(2);
    if (options[key] !== undefined) throw new Error(`duplicate option: ${flag}`);
    options[key] = value;
  }
  return options;
}

export async function appScreenshot({ window = "main", project = process.env.RELAY_PROJECT, out, ...clientOptions } = {}) {
  if (!["main", "popout"].includes(window)) throw new Error("window must be main or popout");
  if (window === "popout" && !project?.trim()) throw new Error("popout requires --project or RELAY_PROJECT");
  const client = createBrowserClient({ ...clientOptions, project: window === "popout" ? project : "" });
  const result = await client("app_screenshot", { window });
  if (out) {
    const destination = resolve(out);
    if (destination !== resolve(result.path)) await copyFile(result.path, destination);
    return { ...result, path: destination };
  }
  return result;
}

export async function appScreenshotTool(args) {
  try {
    const result = await appScreenshot(args);
    const png = await readFile(result.path);
    return { content: [
      { type: "text", text: JSON.stringify(result) },
      { type: "image", mimeType: "image/png", data: png.toString("base64") },
    ] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
}
