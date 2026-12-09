import assert from "node:assert/strict";
import { createServer } from "node:net";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shortSocketDir } from "../lib/socket-dir.mjs";
import { drillEnv } from "../drill-env.mjs";
import {
  appType, appKey, appClick, appNavigate, appRead, appScreenshot, appScreenshotTool, appWindow,
  parseTypeArgs, parseKeyArgs, parseClickArgs, parseNavigateArgs, parseReadArgs, parseScreenshotArgs, parseWindowArgs,
} from "../../lib/app-screenshot.mjs";
import { dep } from "../../lib/dep.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const bus = shortSocketDir("as-");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const path = resolve(bus, "window.png");
const requests = [];
const peers = [];
let response = { path, window: "main" }, passed = 0;
const server = createServer(socket => {
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("data", chunk => {
    buffer += chunk;
    if (!buffer.includes("\n")) return;
    const request = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
    requests.push(request);
    socket.end(JSON.stringify({ id: request.id, ok: true, ...response }) + "\n");
  });
});
async function test(name, run) {
  await run();
  passed++;
  console.log(`  ✓ ${name}`);
}
const env = drillEnv({ AGENT_BUS_DIR: bus, RELAY_PROJECT: "rail", RELAY_URL: "http://127.0.0.1:1", HOME: resolve(bus) });
const cli = args => promisify(execFile)(process.execPath, [join(root, "bin/cli.mjs"), "app", "screenshot", ...args], { cwd: root, env });
const appCli = args => promisify(execFile)(process.execPath, [join(root, "bin/cli.mjs"), "app", ...args], { cwd: root, env });

try {
  await test("type/key argument parsing preserves text and rejects bad flags", () => {
    assert.deepEqual(parseTypeArgs(["", "--selector", "#name"]), { text: "", selector: "#name" });
    assert.deepEqual(parseTypeArgs(["src/hello.ts"]), { text: "src/hello.ts" });
    assert.deepEqual(parseKeyArgs(["Mod+N", "--window", "popout", "--project", "rail"]), { chord: "Mod+N", window: "popout", project: "rail" });
    for (const args of [[], ["x", "y"], ["x", "--selector"], ["x", "--selector", "a", "--selector", "b"]]) assert.throws(() => parseTypeArgs(args));
    for (const args of [[], [""], ["Enter", "Escape"], ["Enter", "--selector", "x"]]) assert.throws(() => parseKeyArgs(args));
  });
  await test("missing app is explicit", async () => {
    await assert.rejects(appScreenshot({ busDir: bus }), { code: "no_app" });
    await assert.rejects(appWindow({ action: "focus", busDir: bus }), { code: "no_app" });
  });
  await test("CLI parser accepts options and rejects unknown, missing and duplicate arguments", () => {
    assert.deepEqual(parseScreenshotArgs([]), {});
    assert.deepEqual(parseScreenshotArgs(["--window", "popout", "--project", "rail", "--out", "a.png"]), { window: "popout", project: "rail", out: "a.png" });
    for (const args of [["--window"], ["--bad", "main"], ["main"], ["--out", "--window"], ["--window", "main", "--window", "popout"]]) {
      assert.throws(() => parseScreenshotArgs(args));
    }
  });
  await test("control verb parsers accept one word plus flags and reject the rest", () => {
    assert.deepEqual(parseWindowArgs(["fullscreen", "--window", "popout", "--project", "rail"]), { action: "fullscreen", window: "popout", project: "rail" });
    for (const args of [["focus", "extra"], ["--bad", "x"], ["--window"], ["--project"], ["focus", "--window", "main", "--window", "popout"]]) {
      assert.throws(() => parseWindowArgs(args), JSON.stringify(args));
    }
    assert.deepEqual(parseNavigateArgs(["code", "--project", "trantor"]), { screen: "code", project: "trantor" });
    assert.deepEqual(parseNavigateArgs(["--lens", "board"]), { screen: "board", lens: "board" });
    assert.throws(() => parseNavigateArgs(["code", "extra"]));
    assert.throws(() => parseNavigateArgs(["code", "--project"]));
    assert.deepEqual(parseClickArgs(["Side by side"]), { name: "Side by side" });
    assert.deepEqual(parseClickArgs(["--selector", "#x", "--window", "popout"]), { selector: "#x", window: "popout" });
    assert.throws(() => parseClickArgs(["Side by side", "--selector", "#x"]));
    assert.throws(() => parseClickArgs(["a", "b"]));
    assert.deepEqual(parseReadArgs(["--selector", "#t"]), { selector: "#t" });
    assert.throws(() => parseReadArgs(["extra"]));
    assert.throws(() => parseReadArgs(["--bad", "x"]));
  });
  await test("invalid window and missing popout project fail before socket access", async () => {
    await assert.rejects(appScreenshot({ window: "bad", busDir: bus }), /window must/);
    await assert.rejects(appScreenshot({ window: "popout", project: "", busDir: bus }), /requires --project/);
  });
  await test("control verbs validate their arguments before the socket", async () => {
    const quiet = shortSocketDir("as-quiet-");
    await assert.rejects(appWindow({ action: "minimize", busDir: quiet }), /action must/);
    await assert.rejects(appWindow({ action: "focus", window: "sideways", busDir: quiet }), /window must/);
    await assert.rejects(appWindow({ action: "focus", window: "popout", project: "", busDir: quiet }), /requires --project/);
    await assert.rejects(appClick({ name: "x", selector: "#y", busDir: quiet }), /name or a selector/);
    await assert.rejects(appClick({ busDir: quiet }), /name or a selector/);
    await assert.rejects(appNavigate({ busDir: quiet }), /screen is required/);
    await rm(quiet, { recursive: true, force: true });
  });
  await writeFile(path, png);
  server.listen(join(bus, "browser.sock"));
  await once(server, "listening");
  await test("main uses the existing socket and ignores project", async () => {
    const result = await appScreenshot({ busDir: bus, project: "ignored" });
    assert.equal(result.path, path);
    assert.equal(requests.at(-1).op, "app_screenshot");
    assert.equal(requests.at(-1).window, "main");
    assert.equal(requests.at(-1).project, "");
  });
  await test("CLI defaults project from RELAY_PROJECT and copies exact PNG bytes to --out", async () => {
    const out = resolve(bus, "copy.png");
    const result = await cli(["--window", "popout", "--out", out]);
    assert.equal(result.stdout.trim(), out);
    assert.equal(requests.at(-1).project, "rail");
    assert.equal(requests.at(-1).window, "popout");
    assert.deepEqual(await readFile(out), png);
    await cli(["--window", "popout", "--project", "other"]);
    assert.equal(requests.at(-1).project, "other");
  });
  await test("window size parses dimensions and restore and rejects malformed sizes", async () => {
    assert.deepEqual(parseWindowArgs(["size", "1100x800"]), { action: "size", size: "1100x800" });
    assert.deepEqual(parseWindowArgs(["size", "restore", "--window", "popout", "--project", "rail"]),
      { action: "size", size: "restore", window: "popout", project: "rail" });
    for (const size of ["", "0x800", "1100x0", "-1x800", "1.5x800", "1100X800", "01x800", "4294967296x800", "1x2x3"]) {
      assert.throws(() => parseWindowArgs(["size", size]), /size must/);
      await assert.rejects(appWindow({ action: "size", size, busDir: bus }), /size must/);
    }
    assert.throws(() => parseWindowArgs(["size"]), /size must/);
    assert.throws(() => parseWindowArgs(["focus", "1100x800"]), /only valid/);
  });
  await test("CLI window size and restore round-trip over the app socket", async () => {
    response = { window: "main", action: "size", width: 1100, height: 800 };
    assert.equal((await appCli(["window", "size", "1100x800"])).stdout.trim(), "the main window size is 1100x800");
    assert.equal(requests.at(-1).op, "app_window");
    assert.equal(requests.at(-1).size, "1100x800");
    response = { window: "popout", action: "size", width: 1440, height: 900 };
    assert.equal((await appCli(["window", "size", "restore", "--window", "popout"])).stdout.trim(), "the popout window size is 1440x900");
    assert.equal(requests.at(-1).size, "restore");
    assert.equal(requests.at(-1).project, "rail");
    response = { ok: false, error: "no_saved_frame", message: "this window has no saved frame to restore" };
    await assert.rejects(appCli(["window", "size", "restore"]), error => error.stderr.includes("no saved frame"));
    response = { path, window: "main" };
  });
  await test("window-not-open propagates through CLI and MCP wrapper", async () => {
    response = { ok: false, error: "window_not_open", message: "popout window is not open for project rail" };
    await assert.rejects(cli(["--window", "popout"]), error => error.code === 1 && error.stderr.includes("project rail"));
    const result = await appScreenshotTool({ window: "popout", project: "rail", busDir: bus });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /project rail/);
    response = { path, window: "main" };
  });
  await test("type/key CLI and clients send input through the app socket", async () => {
    const previousResponse = response;
    response = {};
    await appType({ text: "", selector: "#name", busDir: bus });
    assert.equal(requests.at(-1).op, "app_type");
    assert.equal(requests.at(-1).text, "");
    await appKey({ chord: "Esc", busDir: bus });
    assert.equal(requests.at(-1).op, "app_key");
    assert.equal(requests.at(-1).chord, "Esc");
    await appCli(["type", "src/hello.ts", "--selector", "#name"]);
    assert.equal(requests.at(-1).text, "src/hello.ts");
    assert.equal(requests.at(-1).selector, "#name");
    await appCli(["key", "Mod+N"]);
    assert.equal(requests.at(-1).chord, "Mod+N");
    await assert.rejects(() => appType({}), /text is required/);
    await assert.rejects(() => appKey({}), /chord is required/);
    response = previousResponse;
  });

  await test("MCP registers app_screenshot and returns PNG image and path", async () => {
    const { Client } = await dep("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await dep("@modelcontextprotocol/sdk/client/stdio.js");
    const peer = new Client({ name: "app-screenshot-test", version: "1" });
    peers.push(peer);
    await peer.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "mcp.mjs")], cwd: root, env, stderr: "pipe" }));
    assert.ok((await peer.listTools()).tools.some(tool => tool.name === "app_screenshot"));
    const result = await peer.callTool({ name: "app_screenshot", arguments: { window: "popout" } });
    assert.equal(result.isError, undefined);
    assert.equal(requests.at(-1).project, "rail");
    assert.equal(JSON.parse(result.content[0].text).path, path);
    assert.equal(result.content[1].mimeType, "image/png");
    assert.deepEqual(Buffer.from(result.content[1].data, "base64"), png);
  });
  await test("missing saved PNG is an MCP error", async () => {
    response = { path: join(bus, "missing.png") };
    assert.equal((await appScreenshotTool({ busDir: bus })).isError, true);
    response = { path, window: "main" };
  });
  await test("CLI window/navigate/click/read verbs round-trip over the socket", async () => {
    response = { window: "popout", action: "fullscreen", fullscreen: true };
    assert.equal((await appCli(["window", "fullscreen", "--window", "popout"])).stdout.trim(), "the popout window is fullscreen");
    assert.equal(requests.at(-1).op, "app_window");
    assert.equal(requests.at(-1).action, "fullscreen");
    assert.equal(requests.at(-1).window, "popout");
    assert.equal(requests.at(-1).project, "rail");
    response = { window: "main", action: "unfullscreen", fullscreen: false };
    assert.equal((await appCli(["window", "unfullscreen"])).stdout.trim(), "the main window is not fullscreen");
    assert.equal(requests.at(-1).window, "main");
    assert.equal(requests.at(-1).project, "");
    response = { window: "main", action: "focus" };
    assert.equal((await appCli(["window", "focus"])).stdout.trim(), "focused the main window");
    assert.equal((await appCli(["navigate", "code", "--project", "trantor"])).stdout.trim(), "navigated to code in trantor");
    assert.equal(requests.at(-1).op, "app_navigate");
    assert.equal(requests.at(-1).screen, "code");
    assert.equal(requests.at(-1).project, "trantor");
    assert.equal((await appCli(["navigate", "settings"])).stdout.trim(), "navigated to settings");
    assert.equal(requests.at(-1).screen, "settings");
    assert.equal(requests.at(-1).project, "rail");
    response = { name: "Side by side" };
    assert.equal((await appCli(["click", "Side by side"])).stdout.trim(), 'clicked "Side by side"');
    assert.equal(requests.at(-1).op, "app_click");
    assert.equal(requests.at(-1).name, "Side by side");
    assert.equal(requests.at(-1).window, "main");
    // #14629: several equal matches are an error naming the candidates, never a click
    response = { ok: false, error: "ambiguous", message: '"README.md" matches 2 elements in this window: treeitem "README.md", tab "README.md"' };
    await assert.rejects(appClick({ name: "README.md", busDir: bus }), { code: "ambiguous", message: '"README.md" matches 2 elements in this window: treeitem "README.md", tab "README.md"' });
    await assert.rejects(appCli(["click", "README.md"]), error => error.code === 1 && error.stderr.includes('treeitem "README.md"'));
    assert.equal(requests.at(-1).op, "app_click");
    response = { screen: "code", text: "Trantor on the code screen\n" };
    assert.equal((await appCli(["read", "--selector", "main h1"])).stdout, "Trantor on the code screen\n");
    assert.equal(requests.at(-1).op, "app_read");
    assert.equal(requests.at(-1).selector, "main h1");
    response = { path, window: "main" };
  });
  await test("MCP registers the app control tools and returns their results and errors", async () => {
    const { Client } = await dep("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await dep("@modelcontextprotocol/sdk/client/stdio.js");
    const peer = new Client({ name: "app-control-test", version: "1" });
    peers.push(peer);
    await peer.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "mcp.mjs")], cwd: root, env, stderr: "pipe" }));
    const names = (await peer.listTools()).tools.map(tool => tool.name);
    for (const tool of ["app_window", "app_navigate", "app_click", "app_read"]) assert.ok(names.includes(tool), tool);
    response = { window: "main", width: 1100, height: 800 };
    const sized = await peer.callTool({ name: "app_window", arguments: { action: "size", size: "1100x800" } });
    assert.equal(sized.isError, undefined);
    assert.equal(JSON.parse(sized.content[0].text).width, 1100);
    assert.equal(requests.at(-1).size, "1100x800");
    await peer.callTool({ name: "app_window", arguments: { action: "size", size: "restore" } });
    assert.equal(requests.at(-1).size, "restore");
    response = { screen: "code", project: "trantor" };
    const nav = await peer.callTool({ name: "app_navigate", arguments: { screen: "code", project: "trantor" } });
    assert.equal(nav.isError, undefined);
    assert.equal(JSON.parse(nav.content[0].text).screen, "code");
    assert.equal(requests.at(-1).op, "app_navigate");
    assert.equal(requests.at(-1).project, "trantor");
    response = { name: "Side by side" };
    const click = await peer.callTool({ name: "app_click", arguments: { name: "Side by side" } });
    assert.equal(JSON.parse(click.content[0].text).name, "Side by side");
    assert.equal(requests.at(-1).op, "app_click");
    response = { ok: false, error: "not_found", message: "no element is named \"Nope\" in this window" };
    const missing = await peer.callTool({ name: "app_click", arguments: { name: "Nope" } });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /Nope/);
    response = { path, window: "main" };
  });
  console.log(`${passed} passed, 0 failed`);
} finally {
  for (const peer of peers) await peer.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await rm(bus, { recursive: true, force: true });
}
