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
import { appScreenshot, appScreenshotTool, parseScreenshotArgs } from "../../lib/app-screenshot.mjs";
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

try {
  await test("missing app is explicit", async () => {
    await assert.rejects(appScreenshot({ busDir: bus }), { code: "no_app" });
  });
  await test("CLI parser accepts options and rejects unknown, missing and duplicate arguments", () => {
    assert.deepEqual(parseScreenshotArgs([]), {});
    assert.deepEqual(parseScreenshotArgs(["--window", "popout", "--project", "rail", "--out", "a.png"]), { window: "popout", project: "rail", out: "a.png" });
    for (const args of [["--window"], ["--bad", "main"], ["main"], ["--out", "--window"], ["--window", "main", "--window", "popout"]]) {
      assert.throws(() => parseScreenshotArgs(args));
    }
  });
  await test("invalid window and missing popout project fail before socket access", async () => {
    await assert.rejects(appScreenshot({ window: "bad", busDir: bus }), /window must/);
    await assert.rejects(appScreenshot({ window: "popout", project: "", busDir: bus }), /requires --project/);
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
  await test("window-not-open propagates through CLI and MCP wrapper", async () => {
    response = { ok: false, error: "window_not_open", message: "popout window is not open for project rail" };
    await assert.rejects(cli(["--window", "popout"]), error => error.code === 1 && error.stderr.includes("project rail"));
    const result = await appScreenshotTool({ window: "popout", project: "rail", busDir: bus });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /project rail/);
    response = { path, window: "main" };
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
  });
  console.log(`${passed} passed, 0 failed`);
} finally {
  for (const peer of peers) await peer.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await rm(bus, { recursive: true, force: true });
}
