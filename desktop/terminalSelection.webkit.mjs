// Run on macOS with Playwright and its WebKit installed (NODE_PATH may point to external node_modules):
// node desktop/terminalSelection.webkit.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const { webkit } = createRequire(import.meta.url)("playwright");
const root = fileURLToPath(new URL(".", import.meta.url));
const fixture = `<div id="root" class="v2-root" style="height:450px;display:flex"></div>
<script type="module">
  import React from "react";
  import { createRoot } from "react-dom/client";
  import "/src/styles.css";
  import "/src/v2/theme.css";
  import { TerminalPane, DEFAULT_TERMINAL_DEPS as real } from "/src/features/workspace/TerminalPane.tsx";
  import { setPlainDragEnabled } from "/src/features/workspace/terminalSettings.ts";

  window.setPlainDragEnabled = setPlainDragEnabled;
  window.sent = [];
  navigator.clipboard.writeText = async text => { window.copied = text; };
  const deps = {
    ...real,
    surfaceFor: async () => ({ surface: "fixture", machine: null }),
    createSession: (...args) => window.session = real.createSession(...args),
    termAttach: async (_, write) => {
      window.output = text => write(new TextEncoder().encode(text));
      output("\\x1b[?1000h\\x1b[?1006halpha beta gamma");
      return 1;
    },
    termResize: async () => {},
    termDetach: async () => {},
    termWrite: async (_, data) => { sent.push(data); return ""; },
    subscribeDragDrop: () => () => {}
  };
  createRoot(document.getElementById("root")).render(React.createElement(TerminalPane, {
    project: "fixture", agent: "orchestrator", deps
  }));
</script>`;

async function checkSelection(page, mode, plain) {
  await page.goto(vite.resolvedUrls.local[0] + "fixture.html");
  await page.waitForSelector(".xterm.enable-mouse-events");
  const { x, y, w } = await page.evaluate(enabled => {
    setPlainDragEnabled(enabled);
    const screen = document.querySelector(".xterm-screen");
    if (![...screen.querySelectorAll("canvas")].some(c => c.getContext("webgl2"))) {
      throw new Error("Expected the WebGL renderer");
    }
    const box = screen.getBoundingClientRect();
    return { x: box.x, y: box.y + box.height / session.rows / 2, w: box.width / session.cols };
  }, plain);

  // A device status reply tells us xterm has parsed the preceding mode change.
  async function setTracking() {
    await page.evaluate(mode => {
      sent.length = 0;
      output("\x1b[?" + mode + "h\x1b[5n");
    }, mode);
    await page.waitForFunction(() => sent.includes("\x1b[0n"));
  }
  await setTracking();
  const selection = () => page.evaluate(() => session.getSelection());
  const modifier = plain ? [] : ["Alt"];
  await page.mouse.move(x + w * 0.2, y);
  const reports = () => page.evaluate(() => sent.filter(data => data.startsWith("\x1b[<")));
  if (mode === 1003 && !plain) assert.ok((await reports()).length > 0);
  await page.evaluate(() => { sent.length = 0; });
  if (!plain) await page.keyboard.down("Alt");
  await page.mouse.down();
  await page.mouse.move(x + w * 2.1, y, { steps: 4 });
  if (mode === 1000) await setTracking();
  await page.mouse.move(x + w * 5.1, y, { steps: 6 });
  await page.mouse.up();
  if (!plain) await page.keyboard.up("Alt");
  assert.equal(await selection(), "alpha");
  assert.deepEqual(await reports(), []);
  if (mode === 1000) await setTracking();
  await page.mouse.move(x + w * 12, y);
  assert.equal(await selection(), "alpha", "selection lost before reaching Add to chat");
  await page.getByRole("button", { name: "Add to chat" }).hover();
  await page.keyboard.press("Meta+c");
  assert.equal(await page.evaluate(() => window.copied), "alpha");
  await page.locator(".xterm-screen").dblclick({ position: { x: w * 7, y: 8 }, modifiers: modifier });
  assert.equal(await selection(), "beta");
  await page.keyboard.press("k");
  await page.waitForFunction(() => sent.includes("k"));
  assert.equal(await selection(), "");
  await page.mouse.click(x + w * 14, y);
  if (plain) assert.deepEqual(await reports(), []);
  else assert.ok((await reports()).some(data => data.startsWith("\x1b[<0;")));
  console.log("passed", mode, plain ? "plain" : "Option");
}

const vite = await createServer({ root, server: { port: 0, host: "127.0.0.1", hmr: false, strictPort: false } });
let browser;
try {
  await vite.listen();
  browser = await webkit.launch({ executablePath: process.env.WEBKIT_PATH });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => console.error(error));
  await page.route("**/fixture.html", async route => route.fulfill({
    contentType: "text/html", body: await vite.transformIndexHtml("/fixture.html", fixture),
  }));
  for (const mode of [1000, 1003]) {
    for (const plain of [false, true]) await checkSelection(page, mode, plain);
  }
} finally {
  await browser?.close();
  await vite.close();
}
