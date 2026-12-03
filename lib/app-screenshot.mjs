import { dep } from "./dep.mjs";
import { copyFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createBrowserClient } from "./browser-client.mjs";

const { z } = await dep("zod");

const WINDOWS = ["main", "popout"];
const WINDOW_ACTIONS = ["fullscreen", "unfullscreen", "focus", "size"];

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

// One parser for the control verbs: --flags that take a value, plus up to one bare word
// (the action, the screen or the click target).
function parseControlArgs(argv, { flagNames, maxPositional, usage }) {
  const flags = new Set(flagNames);
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (flags.has(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`usage: ${usage}`);
      const key = arg.slice(2);
      if (options[key] !== undefined) throw new Error(`duplicate option: ${arg}`);
      options[key] = value;
      i++;
    } else if (arg.startsWith("--")) {
      throw new Error(`usage: ${usage}`);
    } else if (positional.length < maxPositional) {
      positional.push(arg);
    } else {
      throw new Error(`usage: ${usage}`);
    }
  }
  return { options, positional };
}

export function parseWindowArgs(argv) {
  const { options, positional } = parseControlArgs(argv, {
    flagNames: ["--window", "--project"], maxPositional: 2,
    usage: "trantor app window <fullscreen|unfullscreen|focus|size WxH|size restore> [--window main|popout] [--project name]",
  });
  const [action, size] = positional;
  checkWindowSize(action, size);
  return { ...(action !== undefined && { action }), ...(size !== undefined && { size }), ...options };
}

export function parseNavigateArgs(argv) {
  const { options, positional } = parseControlArgs(argv, {
    flagNames: ["--project", "--lens"], maxPositional: 1,
    usage: "trantor app navigate <screen> [--project name]",
  });
  return { ...(positional[0] ?? options.lens) !== undefined && { screen: positional[0] ?? options.lens }, ...options };
}

export function parseClickArgs(argv) {
  const { options, positional } = parseControlArgs(argv, {
    flagNames: ["--window", "--project", "--selector"], maxPositional: 1,
    usage: "trantor app click <name> [--selector css] [--window main|popout] [--project name]",
  });
  if (positional[0] !== undefined && options.selector !== undefined) throw new Error("choose one target: a name or --selector");
  return { ...(positional[0] !== undefined && { name: positional[0] }), ...options };
}

export function parseTypeArgs(argv) {
  const { options, positional } = parseControlArgs(argv, {
    flagNames: ["--window", "--project", "--selector"], maxPositional: 1,
    usage: "trantor app type <text> [--selector css] [--window main|popout] [--project name]",
  });
  if (positional[0] === undefined) throw new Error("text is required");
  return { text: positional[0], ...options };
}

export function parseKeyArgs(argv) {
  const { options, positional } = parseControlArgs(argv, {
    flagNames: ["--window", "--project"], maxPositional: 1,
    usage: "trantor app key <chord> [--window main|popout] [--project name]",
  });
  if (!positional[0]?.trim()) throw new Error("chord is required");
  return { chord: positional[0], ...options };
}

export function parseReadArgs(argv) {
  const { options } = parseControlArgs(argv, {
    flagNames: ["--window", "--project", "--selector"], maxPositional: 0,
    usage: "trantor app read [--selector css] [--window main|popout] [--project name]",
  });
  return options;
}

function checkWindow({ window = "main", project }) {
  if (!WINDOWS.includes(window)) throw new Error("window must be main or popout");
  if (window === "popout" && !project?.trim()) throw new Error("popout requires --project or RELAY_PROJECT");
  return project;
}

function checkWindowSize(action, size) {
  if (action !== "size") {
    if (size !== undefined) throw new Error("size is only valid with the size action");
    return;
  }
  if (size === "restore") return;
  const parsed = z.string().regex(/^([1-9][0-9]*)x([1-9][0-9]*)$/).safeParse(size);
  const parts = parsed.success && parsed.data.split("x");
  if (!parts || parts.some(value => Number(value) > 4294967295)) {
    throw new Error("size must be positive integer WxH logical pixels or restore");
  }
}

export async function appWindow({ action, size, window = "main", project = process.env.RELAY_PROJECT, ...clientOptions } = {}) {
  if (!WINDOW_ACTIONS.includes(action)) throw new Error("action must be fullscreen, unfullscreen, focus or size");
  project = checkWindow({ window, project });
  const client = createBrowserClient({ ...clientOptions, project: window === "popout" ? project : "" });
  checkWindowSize(action, size);
  return await client("app_window", { action, window, ...(size !== undefined && { size }) });
}

export async function appNavigate({ screen, lens, project = process.env.RELAY_PROJECT, ...clientOptions } = {}) {
  const target = screen ?? lens;
  if (!target?.trim()) throw new Error("screen is required");
  const client = createBrowserClient({ ...clientOptions, project: project ?? "" });
  return await client("app_navigate", { screen: target });
}

export async function appClick({ name, selector, window = "main", project = process.env.RELAY_PROJECT, ...clientOptions } = {}) {
  project = checkWindow({ window, project });
  if ((name !== undefined) === (selector !== undefined)) throw new Error("give a name or a selector");
  const client = createBrowserClient({ ...clientOptions, project: window === "popout" ? project : "" });
  return await client("app_click", { name, selector, window });
}

export async function appType({ text, selector, window = "main", project = process.env.RELAY_PROJECT, ...clientOptions } = {}) {
  project = checkWindow({ window, project });
  if (!z.string().safeParse(text).success) throw new Error("text is required");
  const client = createBrowserClient({ ...clientOptions, project: window === "popout" ? project : "" });
  return await client("app_type", { text, selector, window });
}

export async function appKey({ chord, window = "main", project = process.env.RELAY_PROJECT, ...clientOptions } = {}) {
  project = checkWindow({ window, project });
  if (!chord?.trim()) throw new Error("chord is required");
  const client = createBrowserClient({ ...clientOptions, project: window === "popout" ? project : "" });
  return await client("app_key", { chord, window });
}

export async function appRead({ window = "main", project = process.env.RELAY_PROJECT, selector, maxChars, ...clientOptions } = {}) {
  project = checkWindow({ window, project });
  const client = createBrowserClient({ ...clientOptions, project: window === "popout" ? project : "" });
  return await client("app_read", { ...(selector && { selector }), ...(maxChars && { max_chars: maxChars }), window });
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

/** The MCP shape for the control verbs: the JSON result, or the explicit error. */
export async function appControlTool(run) {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await run()) }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
}
