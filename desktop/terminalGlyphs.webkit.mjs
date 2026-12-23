// Letters must survive the browser's GPU process being replaced. Same setup as terminalSelection.webkit.mjs:
// NODE_PATH=<node_modules with playwright> node desktop/terminalGlyphs.webkit.mjs
// TERMINAL_BROWSER=chromium runs it where WebKit is not installed.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const engine = createRequire(import.meta.url)("playwright")[process.env.TERMINAL_BROWSER || "webkit"];
const root = fileURLToPath(new URL(".", import.meta.url));
const fixture = `<div id="one" style="height:200px"></div><div id="two" style="height:200px"></div>
<script type="module">
  import { DEFAULT_TERMINAL_DEPS as real } from "/src/features/workspace/TerminalPane.tsx";
  // The atlas pages are square 2D canvases outside the document.
  const pages = [];
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
    const context = getContext.call(this, kind, ...rest);
    if (kind === "2d" && !pages.includes(context)) pages.push(context);
    return context;
  };
  window.emptyPages = () => {
    const atlas = pages.filter(p => p.canvas.width >= 512 && p.canvas.width === p.canvas.height);
    for (const page of atlas) page.clearRect(0, 0, page.canvas.width, page.canvas.height);
    return atlas.length;
  };
  window.sessions = ["one", "two"].map(id => real.createSession(document.getElementById(id), { project: id, agent: "orchestrator" }));
  window.type = text => Promise.all(sessions.map(s => { s.write(new TextEncoder().encode(text)); return s.drain(); }));
  window.contexts = () => [...document.querySelectorAll(".xterm-screen canvas")].map(c => c.getContext("webgl2")).filter(Boolean);
  window.ready = true;
</script>`;

// What the page shows, not what the terminal reports about itself.
const look = async page => {
  const frames = [];
  for (const id of ["one", "two"]) {
    const { x, y } = await page.locator("#" + id + " .xterm-screen").boundingBox();
    frames.push((await page.screenshot({ clip: { x, y, width: 300, height: 40 } })).toString("base64"));
  }
  return frames;
};

async function settled(page, wanted, label) {
  const end = Date.now() + 8000;
  let same = false;
  while (!same && Date.now() < end) {
    same = JSON.stringify(await look(page)) === JSON.stringify(wanted);
    if (!same) await page.evaluate(() => new Promise(requestAnimationFrame));
  }
  assert.ok(same, "letters are missing after " + label);
  console.log("passed", label);
}

async function openPage(browser, url) {
  const page = await browser.newPage();
  page.on("pageerror", error => console.error(error));
  // Vite's client reloads the page when its own socket fails.
  await page.routeWebSocket(/.*/, () => {});
  await page.clock.install();
  await page.route("**/fixture.html", async route => route.fulfill({
    contentType: "text/html", body: await vite.transformIndexHtml("/fixture.html", fixture),
  }));
  await page.goto(url + "fixture.html");
  await page.waitForFunction(() => window.ready);
  const blank = await look(page);
  await page.evaluate(() => type("Default text stays visible\r\n\x1b[32mgreen\x1b[0m and more\r\n"));
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.ok(await page.evaluate(() => contexts().length === 2), "Expected the WebGL renderer");
  const drawn = await look(page);
  assert.notDeepEqual(drawn, blank);
  return { page, drawn };
}

const vite = await createServer({ root, cacheDir: join(tmpdir(), "trantor-terminal-glyphs"), server: { port: 0, host: "127.0.0.1", hmr: false } });
let browser;
try {
  await vite.listen();
  browser = await engine.launch({ executablePath: process.env.WEBKIT_PATH });
  const url = vite.resolvedUrls.local[0];
  const failures = [];
  // The first visit can reload once while Vite prepares its packages.
  const first = await browser.newPage();
  await first.route("**/fixture.html", async route => route.fulfill({
    contentType: "text/html", body: await vite.transformIndexHtml("/fixture.html", fixture),
  }));
  await first.goto(url + "fixture.html", { waitUntil: "networkidle" });
  await first.close();
  const scenario = async (label, act) => {
    const { page, drawn } = await openPage(browser, url);
    try {
      await act(page);
      await settled(page, drawn, label);
    } catch (error) {
      failures.push(label);
      console.error("FAILED", label, error.message);
    } finally { await page.close(); }
  };
  await scenario("a replaced GPU process", page => page.evaluate(async () => {
    const lost = contexts().map(gl => ({ canvas: gl.canvas, extension: gl.getExtension("WEBGL_lose_context") }));
    const event = name => Promise.all(lost.map(({ canvas }) => new Promise(done => canvas.addEventListener(name, done, { once: true }))));
    const gone = event("webglcontextlost");
    for (const { extension } of lost) extension.loseContext();
    await gone;
    // Restoring is only allowed once the event has finished.
    await new Promise(requestAnimationFrame);
    if (!emptyPages()) throw new Error("No atlas page found");
    const back = event("webglcontextrestored");
    for (const { extension } of lost) extension.restoreContext();
    await back;
  }));
  // An empty page reaches the screen with the next new letter, without any context event.
  const lose = page => page.evaluate(async () => {
    if (!emptyPages()) throw new Error("No atlas page found");
    await type("\x1b[5;1H\x1b[35mnew\x1b[0m\x1b[3;1H");
  });
  await scenario("emptied pages and the window coming to the front", async page => {
    await lose(page);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  });
  await scenario("emptied pages and the periodic check", async page => {
    await lose(page);
    await page.clock.runFor(31_000);
  });
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await vite.close();
}
