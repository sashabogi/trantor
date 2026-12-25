// #18106: which shell commands start a headless coding agent. It only reads, nothing is run.
// What it can't read is null: a command is never refused on a guess.
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";

const LIMIT = 256 * 1024;
// The rest of a '...', $'...' or `...` span, from just after its opening mark.
const SINGLE = /([^']*)'/y, ANSI = /((?:\\[^]|[^\\'])*)'/y, BACKTICK = /((?:\\[^]|[^\\`])*)`/y;

// Turns a script into simple commands, with "(" and ")" around each subshell. A command is its words,
// the files it writes and its heredoc body. Quoted text stays inside its word, comments are dropped.
class Lexer {
  i = 0; events = [];
  constructor(src) { this.src = src; }
  fail() { throw new SyntaxError("unreadable shell input"); }
  take(pattern) {
    pattern.lastIndex = this.i;
    const found = pattern.exec(this.src) ?? this.fail();
    this.i = pattern.lastIndex;
    return found[1];
  }
  arithmetic() {
    for (let depth = 0; this.i < this.src.length; this.i++) {
      if (this.src[this.i] === "(") depth++;
      else if (this.src[this.i] === ")" && --depth === 0) { this.i++; return "$()"; }
    }
    return this.fail();
  }
  substitution() { this.events.push("("); this.list(true); return this.events.push(")") && "$()"; }
  dollar(quoted) {
    if (this.src.startsWith("((", this.i)) return this.arithmetic();
    const next = this.src[this.i];
    if (next === "(") { this.i++; return this.substitution(); }
    if (next === "{") { this.i++; return "${" + this.span("}", false) + "}"; }
    if (next === "'" && !quoted) { this.i++; return this.take(ANSI); }
    return "$";
  }
  // One unit of a word: the text it stands for.
  part(quoted) {
    const c = this.src[this.i++];
    if (c === "$") return this.dollar(quoted);
    if (c === "`") return this.events.push("(", ...lex(this.take(BACKTICK).replace(/\\([`$\\])/g, "$1")), ")") && "$()";
    if (c === "\\") {
      const next = this.src[this.i++] ?? "";
      if (next === "\n") return "";
      return quoted && !"$`\"\\".includes(next) ? c + next : next;
    }
    if (!quoted && c === "'") return this.take(SINGLE);
    if (!quoted && c === '"') return this.span('"', true);
    return c;
  }
  span(end, quoted) {
    let out = "";
    while (this.i < this.src.length) {
      if (this.src[this.i] === end) { this.i++; return out; }
      out += this.part(quoted);
    }
    return this.fail();
  }
  // Takes each heredoc body off the text and gives it to the command that asked for it.
  skipHeredocs(heredocs) {
    for (const { end, tabs, command } of heredocs.splice(0)) {
      const stop = new RegExp(`^${tabs ? "\\t*" : ""}${end.replace(/\W/g, "\\$&")}$`, "gm");
      stop.lastIndex = this.i;
      const found = stop.exec(this.src);
      const body = this.src.slice(this.i, found?.index);
      command.input = tabs ? body.replace(/^\t+/gm, "") : body;
      this.i = found ? stop.lastIndex + 1 : this.src.length;
    }
  }
  list(nested) {
    let command = { words: [], writes: [] }, word = null, redirect = null, depth = 0;
    const heredocs = [];
    const endWord = () => {
      if (word === null) return;
      if (/^<<-?$/.test(redirect)) heredocs.push({ end: word, tabs: redirect === "<<-", command });
      else if (redirect === "<<<") command.input = word;
      else if (!redirect) command.words.push(word);
      else if (redirect.includes(">")) command.writes.push(word);
      word = redirect = null;
    };
    const endCommand = piped => {
      endWord();
      if (command.words.length) this.events.push(Object.assign(command, { piped }));
      command = { words: [], writes: [] }; redirect = null;
    };
    const { src } = this;
    while (this.i < src.length) {
      const c = src[this.i];
      if (c === " " || c === "\t") { endWord(); this.i++; }
      else if (src.startsWith("\\\n", this.i)) this.i += 2;
      else if (c === "#" && word === null) this.take(/([^\n]*)/y);
      else if (c === "\n") { endCommand(); this.i++; this.skipHeredocs(heredocs); }
      else if ((c === "<" || c === ">") && src[this.i + 1] === "(") { this.i += 2; word = (word ?? "") + this.substitution(); }
      else if (c === "<" || c === ">" || src.startsWith("&>", this.i)) {
        if (/^\d+$/.test(word ?? "")) word = null;
        endWord();
        redirect = this.take(/(&>>?|<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/y);
      } else if (c === ";" || c === "&" || c === "|") { endCommand(c === "|" && src[this.i + 1] !== "|"); this.i++; }
      else if (c === "(") {
        const opens = word === null && (!command.words.length || /^(if|while|until|for)$/.test(command.words.at(-1)));
        if (opens && src[this.i + 1] === "(") this.arithmetic();
        else { endCommand(); this.i++; depth++; this.events.push("("); }
      } else if (c === ")") {
        endCommand(); this.i++;
        if (depth) { depth--; this.events.push(")"); }
        else if (nested) return;
      } else word = (word ?? "") + this.part(false);
    }
    endCommand();
    return nested ? this.fail() : this.events;
  }
}

const lex = src => new Lexer(src).list(false);

const HEADLESS = /^(--print|--prompt|-p)(=|$)/;
const SIGNALS = "-s --signal -k --kill-after";
export const AGENTS = {
  codex: { sub: ["exec", "e", "review"], version: "-V", values: "-c --config -m --model -p --profile -s --sandbox -C --cd " +
    "-a --ask-for-approval -i --image --add-dir --enable --disable --remote --remote-auth-token-env --local-provider --env" },
  claude: { flag: /^(--print|-p|-cp|-pc)(=|$)/, version: "-v" },
  kimi: { flag: HEADLESS, version: "-V" },
  qwen: { flag: HEADLESS, version: "-v" },
  gemini: { flag: HEADLESS, version: "-v" },
  opencode: { sub: ["run"], version: "-v", values: "--log-level --port --hostname --mdns-domain --cors -m --model -s --session --agent" },
  dsh: { version: "-V", values: "--profile --patch" },
};
// The options of each wrapper that take the next word as their value.
const WRAPPERS = {
  env: "-u --unset -C --chdir -P", nohup: "", nice: "-n --adjustment", caffeinate: "-t -w",
  timeout: SIGNALS, gtimeout: SIGNALS, command: "", exec: "-a", npx: "-p --package", bunx: "-p --package",
  time: "", setsid: "", sudo: "-u -g -h -p -C -D -r -t -U",
};
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "}", "coproc"]);
const PACKAGES = { "claude-code": "claude", "gemini-cli": "gemini", "qwen-code": "qwen", "opencode-ai": "opencode", "kimi-code": "kimi" };

const programName = (word = "", name = basename(word).replace(/(?!^)@.*$/, "")) => Object.hasOwn(PACKAGES, name) ? PACKAGES[name] : name;

// Index of the first word that is neither an option nor an option's value.
export function operand(args, values = "") {
  const takes = values.split(" ");
  let i = 0;
  while (i < args.length && /^[-+]./.test(args[i])) {
    const last = /^-[A-Za-z]+$/.test(args[i]) ? "-" + args[i].at(-1) : args[i];
    i += takes.includes(args[i]) || takes.includes(last) ? 2 : 1;
  }
  return i;
}

// The program a command really runs, with assignments, shell keywords and wrappers stepped over.
function unwrap(words) {
  let rest = words;
  for (;;) {
    const name = programName(rest[0]);
    if (KEYWORDS.has(rest[0]) || /^[A-Za-z_]\w*\+?=/.test(rest[0])) rest = rest.slice(1);
    else if (["npm", "pnpm", "yarn"].includes(name) && ["exec", "dlx"].includes(rest[1])) rest = ["npx", ...rest.slice(2)];
    else if (Object.hasOwn(WRAPPERS, name)) {
      if (name === "command" && /^-\w*[vV]/.test(rest[1] ?? "")) return [];
      rest = rest.slice(1);
      rest = rest.slice(operand(rest, WRAPPERS[name]) + (name.endsWith("timeout") ? 1 : 0));
    } else return rest;
  }
}

function startsAgent(name, args) {
  const cli = AGENTS[name];
  const end = args.indexOf("--");
  const flags = end < 0 ? args : args.slice(0, end);
  if (flags.some(a => ["--help", "-h", "--version", cli.version].includes(a) || a.startsWith("--dump-"))) return false;
  const first = cli.flag ? flags[0] : flags[operand(flags, cli.values)];
  if (["login", "logout", "mcp"].includes(first)) return false;
  if (cli.flag) return flags.some(a => cli.flag.test(a));
  return cli.sub ? cli.sub.includes(first) : first !== "plugin";
}

// A path as the shell would see it from dir, or null when a variable leaves it unknown.
function locate(dir, path) {
  const full = path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, () => process.env.HOME ?? "~")
    .replace(/^(\$PWD|\$\{PWD\})(?=\/|$)/, found => dir ?? found);
  return full.includes("$") ? null : isAbsolute(full) ? full : dir && resolve(dir, full);
}

const readSmall = path => (stat => stat.isFile() && stat.size <= LIMIT ? readFileSync(path, "utf8") : null)(statSync(path));

// A file this command writes itself isn't on disk yet, so its heredoc body stands in.
export function fileText(path, state) {
  const full = locate(state.dir, path);
  try { return state.written.get(full ?? path) ?? (full && state.readFile(full)); } catch { return null; }
}

// One level only: a script started from inside a script is not read.
export function scriptStart(path, state, direct = false) {
  if (state.script) return null;
  const text = fileText(path, state);
  if (!text || Buffer.byteLength(text) > LIMIT) return null;
  // A program run by its path is only read when it is a shell script.
  if (direct && !/\.(sh|bash|zsh)$/.test(path) && !/^#!.*\b(ba|z|da|k)?sh\b/.test(text)) return null;
  return inspect(text, { ...state, script: true });
}

function shellStart(args, state, input) {
  const at = operand(args, "-o +o -O +O --rcfile --init-file"), letters = args.slice(0, at).filter(a => /^-[A-Za-z]+$/.test(a)).join("");
  if (letters.includes("n")) return null;
  if (letters.includes("c")) return inspect(args[at] ?? "", state);
  if (at < args.length && args[at] !== "-" && !letters.includes("s")) return scriptStart(args[at], state);
  return inspect(input ?? "", state);
}

function commandStart([program, ...args], state, input) {
  const name = programName(program), via = state.script ? "script" : "command";
  if (Object.hasOwn(AGENTS, name)) return (state.counts ?? startsAgent)(name, args) ? { agent: name, via } : null;
  const opened = state.window?.(name, args, state, input);
  if (opened !== undefined) return opened;
  if (/^(ba|z|da|k)?sh$/.test(name)) return shellStart(args, state, input);
  if (program === "source" || program === ".") return args.length ? scriptStart(args[0], state) : null;
  return program.includes("/") ? scriptStart(program, state, true) : null;
}

// cat and tee hand a heredoc on: to the files they write and, through a pipe, to the next command.
function handOn([program, ...args], { writes, piped }, input, dir, written) {
  const name = programName(program);
  if (input === null || !(name === "tee" || (name === "cat" && args.every(a => a === "-")))) return null;
  for (const path of name === "tee" ? [...args.filter(a => !a.startsWith("-")), ...writes] : writes) {
    const key = locate(dir, path) ?? path;
    written.set(key, `${written.get(key) ?? ""}${input}\n`);
  }
  return piped ? input : null;
}

export function inspect(source, state) {
  let events, { dir } = state, piped = null;
  try { events = lex(source); } catch { return null; }
  const outer = [];
  for (const event of events) {
    if (event === "(") outer.push(dir);
    else if (event === ")") dir = outer.pop();
    else {
      const run = unwrap(event.words), input = event.input ?? piped;
      piped = handOn(run, event, input, dir, state.written);
      if (run[0] === "cd" || run[0] === "pushd") dir = locate(dir, run[1 + operand(run.slice(1))] ?? "~");
      else if (run.length) {
        const found = commandStart(run, { ...state, dir }, input);
        if (found) return found;
      }
    }
  }
  return null;
}

// window: what a program opens in a terminal of its own (lib/direct-terminal.mjs); counts: which runs count.
export function directAgentStart(command, { cwd = process.cwd(), readFile = readSmall, window, counts } = {}) {
  return inspect(String(command ?? ""), { dir: cwd, readFile, window, counts, script: false, written: new Map() });
}
