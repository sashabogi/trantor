// #17047. The app socket drives production controls. Independent observers supply the verdicts.
import { setTimeout as sleep } from "node:timers/promises";
import { asString } from "../lib/decode.mjs";

export const CHECKS = ["window-prev", "window-fullscreen", "terminal", "browser-wide", "browser-side", "chat-answer", "chat-own-words", "phone-answer-late"];

export async function until(label, read, timeout = 12000) {
  const end = Date.now() + timeout;
  let last;
  do {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      last = error.message;
    }
    await sleep(300);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}${last ? ` (${last})` : ""}`);
}

function contains(outer, inner) {
  return inner.width > 0 && inner.height > 0 &&
    inner.x >= outer.x - 1 && inner.y >= outer.y - 1 &&
    inner.x + inner.width <= outer.x + outer.width + 1 &&
    inner.y + inner.height <= outer.y + outer.height + 1;
}

export function windowFixture(screen, missing) {
  const scale = screen.scale;
  const x = Math.round((screen.x + 32) * scale);
  const y = Math.round((screen.y + 56) * scale);
  return { main: {
    x: missing ? 1000000 : x, y, prev_x: 1000000, prev_y: y,
    width: Math.round(Math.min(1024, screen.width - 64) * scale),
    height: Math.round(Math.min(680, screen.height - 96) * scale),
    visible: true, decorated: true, maximized: false, fullscreen: missing,
  } };
}

export function restored({ window, displays, fullscreen }, saved, repaired) {
  const screen = displays.find(d => contains(d, window));
  if (!screen || fullscreen !== false) throw new Error(`Window off display or fullscreen: ${JSON.stringify(window)}`);
  // The plugin can ignore a corrupt snapshot and open at defaults. Prove the fixture was processed.
  if (!saved.main.fullscreen && Math.abs(window.width * screen.scale - saved.main.width) > 2) {
    throw new Error("The saved window size was not restored");
  }
  if (repaired.main?.prev_x === saved.main.prev_x || repaired.main?.fullscreen) {
    throw new Error("The temporary window state still contains the invalid restore target");
  }
  return { window, screen };
}

export function browserFrames({ window, webviews }, open) {
  const visible = webviews.filter(v => v.width > 0 && v.height > 0 &&
    v.x < window.x + window.width && v.y < window.y + window.height &&
    v.x + v.width > window.x && v.y + v.height > window.y);
  const [shell, page] = visible.sort((a, b) => b.width * b.height - a.width * a.height);
  if (visible.length !== (open ? 2 : 1) || shell.width < window.width - 4 ||
      shell.height < window.height * 0.8 || (open && (!contains(shell, page) || page.width >= shell.width))) {
    throw new Error(`Expected shell${open ? " and a native page inside it" : " alone after close"}, saw ${JSON.stringify(visible)}`);
  }
  return visible;
}

export async function browser({ app, frames, url }, mode) {
  await app("app_key", { chord: "Mod+l" });
  await app("app_click", { name: `${mode} browser` });
  await until(`${mode} placement`, () => app("app_read", {
    selector: `[aria-label="${mode} browser"][aria-pressed="true"]`,
  }));
  const loaded = await app("open", { url });
  if (loaded.url !== url || loaded.loading) throw new Error(`Local page did not load at ${url}`);
  const before = await until("native browser frame", () => browserFrames(frames(), true));
  await app("app_click", { name: "Close browser" });
  await until("closed browser button", () => app("app_read", { selector: '[aria-label="Browser"][aria-pressed="false"]' }));
  await until("native page removal", () => browserFrames(frames(), false));
  await sleep(500);
  return { before, after: browserFrames(frames(), false) };
}

export const TERMINAL_FACE = '[role="group"][aria-label="Session view"] button:nth-of-type(2)';

export function atBottom(scroll) {
  return scroll?.offset_from_bottom === 0 && scroll.max_offset_from_bottom > 0;
}

const CHAT_FACE = '[role="group"][aria-label="Session view"] button:nth-of-type(1)';

async function terminalWidths({ app, pane, readPane, marker }) {
  const size = size => app("app_window", { action: "size", size });
  const measure = async name => {
    // Allow the divider debounce and repaint to finish. Only command output contains
    // the full marker followed by digits, so an echoed command cannot pass.
    await sleep(500);
    const tag = 'GRID-' + marker + '-' + name;
    pane("run", "printf '\\n" + tag + "-%s\\n' \"$(stty size)\"");
    const match = await until(name + " stty size", () => readPane().match(new RegExp(tag + "-\\s*(\\d+)\\s+(\\d+)")));
    const rows = Number(match[1]);
    const cols = Number(match[2]);
    if (!rows || !cols) throw new Error("Empty terminal grid");
    const selector = '[data-layout="orchestrator"] [data-agent-slot="__orchestrator__"] [data-interactive="true"] ' +
      '[data-terminal-cols="' + cols + '"][data-terminal-rows="' + rows + '"]';
    await app("app_read", { selector });
    return cols;
  };
  try {
    await size("1040x700");
    const narrow = await measure("narrow");
    await size("1420x860");
    const wide = await measure("wide");
    if (wide <= narrow) throw new Error("PTY did not widen: " + narrow + " to " + wide);
    await app("app_click", { selector: CHAT_FACE });
    await until("Chat face selected", () => app("app_read", { selector: CHAT_FACE + '[aria-pressed="true"]' }));
    await app("app_click", { selector: TERMINAL_FACE });
    const revealed = await measure("revealed");
    if (revealed !== wide) throw new Error("Terminal lost the wide PTY after Chat");
    return { narrow, wide, revealed };
  } finally {
    await size("restore");
  }
}

const GLYPHS = '[data-layout="orchestrator"] [data-agent-slot="__orchestrator__"] [data-interactive="true"] ' +
  '[data-terminal-glyphs="ok"]:not([data-terminal-repaired])';

/** The app reads letters back from the drawn canvas and marks the terminal. A repair along the way fails too. */
export async function visibleGlyphs(app) {
  await until("letters visible after Chat", () => app("app_read", { selector: GLYPHS }));
  await app("app_click", { selector: '[data-seat-view-bar] [aria-label^="More actions for"]' });
  await app("app_click", { name: "Redraw terminal" });
  await until("letters visible after Redraw terminal", () => app("app_read", { selector: GLYPHS }));
  return true;
}

export async function terminal(ctx) {
  const { app, pane, scroll, readPane, marker } = ctx;
  pane("run", `seq 1 600; printf 'NEWEST-%s\\n' ${marker}`);
  await until("terminal history", () => readPane().includes(`NEWEST-${marker}`));
  const old = await scroll(100);
  if (!(old.offset_from_bottom > 0)) throw new Error("Could not seed inherited scrollback");
  await workspace(app);
  // A tab and the Session view face are both named "Terminal"; click the face.
  await app("app_click", { selector: TERMINAL_FACE });
  const current = async () => {
    const s = await scroll();
    if (!atBottom(s)) throw new Error(`pane offset ${s.offset_from_bottom} of ${s.max_offset_from_bottom}`);
    // Check the visible app scrollbar too. A detached renderer can disagree with the server.
    const max = s.max_offset_from_bottom;
    await app("app_read", {
      selector: `[data-agent-slot] [data-interactive="true"] [aria-label="Terminal scrollback"][aria-valuemax="${max}"][aria-valuenow="${max}"]`,
    });
    return s;
  };
  await until("terminal showing the newest line", current);
  await sleep(500);
  const latest = await current();
  if (!latest || !readPane().includes(`NEWEST-${marker}`)) throw new Error("Terminal lost its newest line after opening");
  const widths = await terminalWidths(ctx);
  return { old, latest, widths, glyphs: await visibleGlyphs(app) };
}

export async function workspace(app) {
  await app("app_navigate", { screen: "workspace" });
  await until("workspace session", () => app("app_read", { selector: '[aria-label="Session view"]' }));
  // A fresh install opens release notes over an inert workspace. app_click can reach through it.
  const notes = await app("app_read", { selector: "[data-whats-new]" }).catch(() => null);
  if (notes) {
    await app("app_key", { chord: "Escape" });
    await until("active workspace", () => app("app_read", {
      selector: '[aria-label="Session view"]:not([inert] *)',
    }));
  }
}

export function answered(transcript, marker, pick) {
  let id;
  for (const line of transcript.split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line);
    const blocks = row.message?.content;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (row.type === "assistant" && block.type === "tool_use" && block.name === "AskUserQuestion" &&
          block.input?.questions?.some(q => q.question.includes(marker) && q.options?.some(o => o.label === pick))) {
        id = asString(block.id);
      }
      if (id && row.type === "user" && block.type === "tool_result" && !block.is_error &&
          block.tool_use_id === id && JSON.stringify(block.content)?.includes(pick)) return true;
    }
  }
  return false;
}

export async function chat({ app, marker, startClaude, prompt, readPane, transcript }) {
  const session = await startClaude();
  await workspace(app);
  await app("app_click", { name: "Chat" });
  const pick = `Blue-${marker}`;
  prompt(`Use AskUserQuestion once now. Ask "Choose a color ${marker}?" with header "Color", single-select choices "Red" and "${pick}" in this order. After the answer print only the selected label.`);
  const picker = () => {
    const screen = readPane();
    return screen.includes(pick) && /(?:enter|space)\s+to\s+select/i.test(screen);
  };
  await until("Claude picker in the pane", picker, 90000);
  // PermissionRequest can enable the button just before herdr switches to idle.
  // Require the same enabled choice and live picker across two polls.
  let ready = false;
  await until("enabled Chat option", async () => {
    const previous = ready;
    ready = false;
    const { text } = await app("app_read", { selector: '[data-testid="ask-card"] button:nth-of-type(2):enabled' });
    ready = text.includes(pick) && picker();
    return previous && ready;
  });
  await app("app_click", { name: pick });
  await until("matching AskUserQuestion tool result in Claude's session", () => answered(transcript(session), marker, pick), 60000);
  return { session, pick };
}

/** An answer in the person's own words, long enough for Claude Code to take it for a paste (#18588). */
export async function ownWords({ app, marker, prompt, readPane, transcript }, session) {
  if (!session) throw new Error("The ready answer did not go through, so there is no session to ask again");
  const question = `Which harbor ${marker}?`, pick = `North-${marker}`;
  const words = `Take the small harbor behind the lighthouse instead, and tell me when the boats ${marker} are moved.`;
  prompt(`Use AskUserQuestion once now. Ask "${question}" with header "Harbor", single-select choices "South" and "${pick}" in this order. After the answer print only the word done.`);
  const picker = () => {
    const screen = readPane();
    return screen.includes(pick) && /enter\s+to\s+select/i.test(screen);
  };
  await until("the second picker in the pane", picker, 90000);
  const field = '[data-testid="ask-card"] input[placeholder^="Other"]:enabled';
  await until("the field for own words", async () => {
    const { text } = await app("app_read", { selector: '[data-testid="ask-card"]' });
    return text.includes(pick) && await app("app_read", { selector: field }).then(() => true);
  });
  await app("app_type", { selector: field, text: words });
  await until("the enabled Send button", () => app("app_read", { selector: `${field} + button:enabled` }));
  await app("app_click", { selector: `${field} + button:enabled` });
  await until("own words as the answer in Claude's session", () => transcript(session).split("\n")
    .some(line => line.includes('"tool_result"') && line.includes(words)), 20000);
  await app("app_read", { selector: '[aria-label="Session view"] button:nth-of-type(1)[aria-pressed="true"]' });
  return { session, words: words.length };
}

/** The phone answers while herdr is frozen, which is how an overloaded Mac looks to the app (#18597). */
export async function phoneAnswerLate({ marker, prompt, readPane, transcript, openAsk, asOwner, freezeHerdr }, session, frozenMs = 60_000) {
  if (!session) throw new Error("The ready answer did not go through, so there is no session to ask again");
  const pick = `East-${marker}`;
  prompt(`Use AskUserQuestion once now. Ask "Which pier ${marker}?" with header "Pier", single-select choices "West" and "${pick}" in this order. After the answer print only the word done.`);
  await until("the third picker in the pane", () => {
    const screen = readPane();
    return screen.includes(pick) && /enter\s+to\s+select/i.test(screen);
  }, 90000);
  const toolId = await until("the open question's id", () => {
    const ask = openAsk(session);
    return JSON.stringify(ask).includes(pick) && asString(ask.tool_use_id);
  });
  const thaw = freezeHerdr();
  let id;
  try {
    const sent = await asOwner("POST", "/session/answer", { session, toolId, answers: [{ picks: [1] }] });
    id = sent.id;
    if (!Number.isInteger(id)) throw new Error(`The hub did not take the answer: ${JSON.stringify(sent).slice(0, 200)}`);
    await sleep(frozenMs);
  } finally { thaw(); }
  const delivered = await until("the phone's answer in Claude's session", async () => {
    if (answered(transcript(session), marker, pick)) return true;
    const row = await asOwner("GET", `/session/prompt?id=${id}`);
    const { status, error } = row.prompt ?? row;
    // A refusal is final, so waiting longer proves nothing.
    return error ? { refused: `${status}: ${error}` } : false;
  }, 60000);
  if (delivered.refused) throw new Error(`The phone's answer was dropped (${delivered.refused})`);
  return { session, pick, frozenMs };
}
