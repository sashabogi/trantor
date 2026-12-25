// #18151: which shell commands open a coding agent in a terminal window of its own (osascript, open, tmux,
// screen). Trantor doesn't see that window, so an interactive agent counts there too.
import { basename } from "node:path";
import { AGENTS, fileText, inspect, operand, scriptStart } from "./direct-agent.mjs";

// Subcommands that only look after the tool itself and hold no conversation.
const QUIET = {
  claude: "config mcp login logout doctor update upgrade install plugin plugins auth setup-token agents",
  codex: "login logout mcp completion features apply help", kimi: "login logout mcp info export",
  qwen: "mcp extensions", gemini: "mcp extensions", opencode: "auth models upgrade uninstall stats export import mcp agent",
  dsh: "plugin",
};

function interactiveStart(name, args) {
  const cli = AGENTS[name], end = args.indexOf("--");
  const flags = end < 0 ? args : args.slice(0, end);
  if (flags.some(a => ["--help", "-h", "--version", cli.version].includes(a))) return false;
  const first = flags[operand(flags, cli.values ?? "--model -m --permission-mode --settings")];
  return !QUIET[name].split(" ").includes(first);
}

const quote = word => `'${word.replaceAll("'", `'\\''`)}'`;
// One word is a command line of its own, several are a program and its arguments.
const commandLine = words => (words.length === 1 ? words[0] : words.map(quote).join(" "));

// What a window runs, read with the window rule. null when nothing there is an agent.
function inWindow(source, state) {
  const found = source && inspect(source, { ...state, counts: interactiveStart });
  return found ? { agent: found.agent, via: "window" } : null;
}

function inWindowFile(path, state) {
  const found = scriptStart(path, { ...state, counts: interactiveStart });
  return found ? { agent: found.agent, via: "window" } : null;
}

const LITERAL = String.raw`"(?:\\[^]|[^"\\])*"`;
// One operand of an AppleScript `&` chain: a string, or a name whose value is looked up.
const TERM = /[ \t(]*(?:"((?:\\[^]|[^"\\])*)"|([A-Za-z_][\w ]*))[ \t)]*(&?)/y;
const unescape = text => text.replace(/\\([^])/g, (_, c) => ({ n: "\n", r: "\n", t: "\t" })[c] ?? c);

// The text an AppleScript expression stands for, with "x" where only a run would know.
function expression(script, at, variables) {
  let out = "";
  TERM.lastIndex = at;
  for (let found; (found = TERM.exec(script));) {
    const [, literal, name, more] = found;
    out += literal !== undefined ? unescape(literal) : variables.get(name.replace(/\s+(in|with|without)\b.*$/, "").trim()) ?? "x";
    if (!more) break;
  }
  return out;
}

// Strings are matched too, so that a verb inside one is not taken for a statement.
const STATEMENT = new RegExp(`${LITERAL}|\\bset[ \\t]+(\\w+)[ \\t]+to\\b|\\b(do script|do shell script|write text|keystroke|` +
  String.raw`(?:create (?:window|tab)|split \w+)\b[^\n"]*?\bcommand)\b`, "g");

function appleScript(source, state) {
  const script = source.replace(/¬[ \t]*\n/g, " ").replace(/^[ \t]*(--|#).*$/gm, "");
  const variables = new Map(), terminal = /\b(Terminal|iTerm)\b/.test(script);
  for (const found of script.matchAll(STATEMENT)) {
    const [whole, variable, verb] = found, at = found.index + whole.length;
    if (variable) variables.set(variable, expression(script, at, variables));
    if (!verb || (verb === "keystroke" && !terminal)) continue;
    const text = expression(script, at, variables);
    // `do shell script` opens no window: the usual rule holds for it.
    const hit = verb === "do shell script" ? inspect(text, state) : inWindow(text, state);
    if (hit) return hit;
  }
  return javaScript(script, state);
}

function javaScript(script, state) {
  for (const [, , text] of script.matchAll(/\.doScript\(\s*(["'`])((?:\\[^]|(?!\1)[^\\])*)\1/g)) {
    const hit = inWindow(unescape(text), state);
    if (hit) return hit;
  }
  return null;
}

function osascript(args, state, input) {
  const lines = [];
  let at = 0;
  for (; at < args.length && /^-./.test(args[at]); at += 2) {
    if (args[at] === "-e") lines.push(args[at + 1] ?? "");
    else if (!["-l", "-s"].includes(args[at])) at--;
  }
  if (lines.length) return appleScript(lines.join("\n"), state);
  const file = args[at];
  return appleScript((file && file !== "-" ? fileText(file, state) : input) ?? "", state);
}

const TERMINALS = /^(terminal|iterm2?|ghostty|kitty|alacritty|wezterm|warp|com\.apple\.terminal|com\.googlecode\.iterm2|com\.mitchellh\.ghostty)$/i;

// The command a terminal program is told to run: after -e or --, else its operands.
function terminalArgs(args, state) {
  const at = args.findIndex(a => a === "-e" || a === "--" || a === "--command");
  const words = at >= 0 ? args.slice(at + 1) : args.slice(operand(args));
  return words.length ? inWindow(commandLine(words), state) : null;
}

function openCommand(args, state) {
  const split = args.indexOf("--args"), own = split < 0 ? args : args.slice(0, split);
  // -R only shows a file in the Finder, -e and -t open it in an editor.
  if (own.some(a => a === "-R" || a === "-e" || a === "-t")) return null;
  let app = "";
  const files = [];
  for (let i = 0; i < own.length; i++) {
    if (/^-[A-Za-z]*[ab]$/.test(own[i])) app = basename(own[++i] ?? "").replace(/\.app$/i, "");
    else if (["--env", "-i", "-o", "--stdin", "--stdout", "--stderr"].includes(own[i])) i++;
    else if (!own[i].startsWith("-")) files.push(own[i]);
  }
  const terminal = TERMINALS.test(app);
  if (app && !terminal) return null;
  for (const file of files) {
    if (!terminal && !/\.(command|tool)$/.test(file)) continue;
    const hit = inWindowFile(file, state);
    if (hit) return hit;
  }
  return terminal && split >= 0 ? terminalArgs(args.slice(split + 1), state) : null;
}

// The options of each tmux command that take a value; what is left over is what the new pane runs.
const TMUX = {
  "new-session": "-s -n -c -e -x -y -F -t -f", new: "-s -n -c -e -x -y -F -t -f",
  "new-window": "-n -c -e -F -t", neww: "-n -c -e -F -t",
  "split-window": "-c -e -l -p -F -t", splitw: "-c -e -l -p -F -t",
  "respawn-pane": "-c -e -t", respawnp: "-c -e -t", "respawn-window": "-c -e -t", respawnw: "-c -e -t",
  "display-popup": "-c -d -e -h -w -x -y -t -s -S -b -T", popup: "-c -d -e -h -w -x -y -t -s -S -b -T",
};
const KEYS = { Enter: "\n", "C-m": "\n", KPEnter: "\n", "C-j": "\n", Space: " " };

function tmuxPart([sub, ...args], state) {
  if (sub === "send-keys" || sub === "send") {
    const keys = args.slice(operand(args, "-t -N -c"));
    return inWindow(keys.map(key => (Object.hasOwn(KEYS, key) ? KEYS[key] : key)).join(""), state);
  }
  if (!Object.hasOwn(TMUX, sub)) return null;
  const words = args.slice(operand(args, TMUX[sub]));
  return words.length ? inWindow(commandLine(words), state) : null;
}

function tmux(args, state) {
  let part = [];
  for (const word of [...args.slice(operand(args, "-L -S -f -c -T")), ";"]) {
    if (word !== ";") { part.push(word); continue; }
    const hit = part.length ? tmuxPart(part, state) : null;
    if (hit) return hit;
    part = [];
  }
  return null;
}

function screen(args, state) {
  const send = args.indexOf("-X");
  if (send >= 0) {
    const [verb, ...rest] = args.slice(send + 1);
    // screen reads \n and \r in what it types, the shell does not.
    if (verb === "stuff") return inWindow(rest[0]?.replace(/\\[nr]/g, "\n"), state);
    return verb === "screen" ? screen(rest, state) : null;
  }
  // These attach to or list sessions that already run.
  if (args.some(a => /^-(r|x|ls|list|wipe)/.test(a))) return null;
  const words = args.slice(operand(args, "-S -s -T -e -h -c -t -p"));
  return words.length ? inWindow(commandLine(words), state) : null;
}

const OPENERS = { osascript, open: openCommand, tmux, screen, ghostty: terminalArgs, kitty: terminalArgs, alacritty: terminalArgs, wezterm: terminalArgs };

/** The `window` option of directAgentStart: undefined for a program that opens none. */
export function terminalWindow(name, args, state, input) {
  if (!Object.hasOwn(OPENERS, name)) return undefined;
  return name === "osascript" ? osascript(args, state, input) : OPENERS[name](args, state);
}
