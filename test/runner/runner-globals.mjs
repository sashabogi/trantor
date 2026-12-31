import { AGY_SEAT_COMMANDS } from "../../lib/agy-cli.mjs";
import { agyTurn } from "../../lib/seat-drivers/agy.mjs";
import { chooseQuotaContinuation } from "../../lib/quota-continuation.mjs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext, runInNewContext } from "node:vm";
import { drillEnv } from "../drill-env.mjs";
import { snapshotBeforeCut } from "../../bin/cut-snapshot.mjs";
import { claudeSeatProfileFlags } from "../../bin/crew/claude-profile.mjs";
import { codexRelayFlags, codexSeatProfileFlags } from "../../bin/crew/codex-relay.mjs";
import { afterTurn } from "../../lib/burn-guard.mjs";
import * as classify from "../../lib/classify-failure.mjs";
import { capDecision, capExhaustedNote, capHandoffPrompt } from "../../lib/context-cap.mjs";
import { CREW_ADAPTER_VERSION } from "../../lib/dispatcher/harness/contract.mjs";
import { newContainers, recordContainers } from "../../lib/docker-janitor.mjs";
import * as fitness from "../../lib/fitness.mjs";
import { keptAtTurnEnd, markedEnv, stopTreeSync } from "../../lib/process-tree.mjs";
import { codexSessionId, geminiSessionId } from "../../lib/herdr-integration.mjs";
import { projectCommitAuthor, withEnvFiles } from "../../lib/project.mjs";
import { redactKeys } from "../../lib/redact.mjs";
import { reviveCommand } from "../../lib/seat-revival.mjs";
import { ocCompactionLogLine, opencodeSeatProfileEnv } from "../../lib/seat-compaction.mjs";
import { seatSignalPrefix } from "../../lib/seat-signal-guard.mjs";
import { applySeatCommitAuthor } from "../../lib/seat-worktree.mjs";
import { shadowEnv, withSecretExports } from "../../lib/secrets.mjs";
import { costLine } from "../../lib/state/cost.mjs";
import { describeTurn, parseEnvelope } from "../../lib/state/driver.mjs";
import { cardRefs, leftBehind, parseTurnTokens, reasonWithBalances } from "../../lib/turn-policy.mjs";
import * as usage from "../../lib/turn-usage.mjs";
import { startSeatOutputRound } from "../../lib/seat-output-cleanup.mjs";
import { writeTurnState } from "../../lib/turnstate.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
export const RUNNER_SOURCE = fs.readFileSync(join(ROOT, "bin/crew-runner.mjs"), "utf8");
export const RUN_TURN_SOURCE = RUNNER_SOURCE
  .slice(RUNNER_SOURCE.indexOf("async function runTurn("), RUNNER_SOURCE.indexOf("\n// What the NEXT state step"))
  .replaceAll("import.meta.dirname", JSON.stringify(join(ROOT, "bin")));
export const KIMI_CLI_SOURCE = RUNNER_SOURCE.match(/kimi:\s*({ first:[\s\S]*?sid:.*? }),/)[1];

const VM_BUILTINS = new Set(runInNewContext("Object.getOwnPropertyNames(globalThis)"));
const JS_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "export", "extends", "false", "finally", "for", "function", "if", "import",
  "in", "instanceof", "let", "new", "null", "of", "return", "static", "super", "switch", "this",
  "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield", "arguments",
]);
const EXPR_PREFIX_KEYWORDS = new Set([
  "return", "case", "throw", "in", "of", "typeof", "void", "delete", "new", "await", "yield", "else", "do",
]);
const OBJECT_START_KEYWORDS = new Set([
  "return", "throw", "case", "yield", "await", "in", "of", "typeof", "void", "delete", "new",
]);
const EXPR_PREFIX_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=",
  "&=", "|=", "^=", "&&=", "||=", "??=", "!", "~", "+", "-", "*", "/", "%", "**", "<", ">", "<=", ">=",
  "==", "!=", "===", "!==", "&", "|", "^", "&&", "||", "??", "=>", "...", "${",
]);
const OBJECT_START_PUNCT = new Set([
  "(", "[", ",", ":", "?", "=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=",
  "&=", "|=", "^=", "&&=", "||=", "??=", "!", "~", "+", "-", "*", "/", "%", "**", "<", ">", "<=", ">=",
  "==", "!=", "===", "!==", "&", "|", "^", "&&", "||", "??", "${", "...",
]);
const CONT_PUNCT = new Set([
  ".", "?.", "[", "(", "=>", "?", ":", ",", "&&", "||", "??", "+", "-", "*", "/", "%", "**",
  "&", "|", "^", "<<", ">>", ">>>", "==", "!=", "===", "!==", "<", "<=", ">", ">=",
  "=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??=",
]);
const STMT_HEADER_KEYWORDS = new Set(["if", "while", "for", "with"]);
const FOUR_CHAR_PUNCT = new Set([">>>="]);
const THREE_CHAR_PUNCT = new Set(["===", "!==", "...", "??=", "&&=", "||=", "**=", "<<=", ">>=", ">>>"]);
const TWO_CHAR_PUNCT = new Set([
  "=>", "?.", "&&", "||", "??", "==", "!=", "<=", ">=", "++", "--",
  "+=", "-=", "*=", "/=", "%=", "**", "<<", ">>", "&=", "|=", "^=",
]);

function isObjectLiteralStart(prev) {
  if (!prev) return false;
  if (prev.type === "id") return OBJECT_START_KEYWORDS.has(prev.value);
  if (prev.type === "punct") return OBJECT_START_PUNCT.has(prev.value);
  return false;
}

function tokenize(code) {
  const tokens = [];
  const templateStack = [];
  const parenStack = [];
  const braceStack = [];
  let i = 0;
  let newlineBefore = false;
  const n = code.length;

  const isIdStart = ch => /[A-Za-z_$]/.test(ch);
  const isIdPart = ch => /[A-Za-z0-9_$]/.test(ch);

  const pushToken = token => {
    token.newlineBefore = newlineBefore;
    newlineBefore = false;
    tokens.push(token);
  };

  const canStartRegex = () => {
    if (!tokens.length) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.type === "id") return EXPR_PREFIX_KEYWORDS.has(prev.value);
    if (prev.type === "punct") {
      if (prev.value === ")" && prev.stmtHeader) return true;
      if (prev.value === "}" && prev.isBlock) return true;
      return EXPR_PREFIX_PUNCT.has(prev.value);
    }
    return false;
  };

  const scanTemplateChunk = () => {
    const start = i;
    while (i < n) {
      const ch = code[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === "`") { i++; pushToken({ type: "tpl", value: code.slice(start, i) }); return; }
      if (ch === "$" && code[i + 1] === "{") {
        pushToken({ type: "tpl_head", value: code.slice(start, i) });
        i += 2;
        pushToken({ type: "punct", value: "${" });
        templateStack.push(0);
        return;
      }
      i++;
    }
  };

  while (i < n) {
    const ch = code[i];
    if (ch === "\n" || ch === "\r") { newlineBefore = true; i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n" || code[i] === "\r") newlineBefore = true;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      const q = ch;
      i++;
      while (i < n && code[i] !== q) {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      pushToken({ type: "str", value: q });
      continue;
    }
    if (ch === "`") {
      i++;
      scanTemplateChunk();
      continue;
    }
    if (ch === "}" && templateStack.length > 0 && templateStack[templateStack.length - 1] === 0) {
      templateStack.pop();
      i++;
      pushToken({ type: "punct", value: "}$" });
      scanTemplateChunk();
      continue;
    }
    if (ch === "/" && canStartRegex()) {
      i++;
      let inClass = false;
      while (i < n) {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "/" && !inClass) { i++; break; }
        i++;
      }
      while (i < n && /[a-z]/i.test(code[i])) i++;
      pushToken({ type: "regex", value: "//" });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(code[i + 1] || ""))) {
      const start = i;
      let sawDot = ch === ".";
      i++;
      while (i < n) {
        const c = code[i];
        if ((c === "e" || c === "E") && (code[i + 1] === "+" || code[i + 1] === "-")) { i += 2; continue; }
        if (c === "." && !sawDot && code[i + 1] !== ".") { sawDot = true; i++; continue; }
        if (/[0-9a-zA-Z_]/.test(c)) { i++; continue; }
        break;
      }
      pushToken({ type: "num", value: code.slice(start, i) });
      continue;
    }
    if (isIdStart(ch)) {
      const start = i;
      while (i < n && isIdPart(code[i])) i++;
      pushToken({ type: "id", value: code.slice(start, i) });
      continue;
    }
    if (ch === "(") {
      const prev = tokens[tokens.length - 1];
      const stmtHeader = Boolean(
        prev && prev.type === "id" && (
          STMT_HEADER_KEYWORDS.has(prev.value) ||
          (prev.value === "await" && tokens[tokens.length - 2]?.type === "id" && tokens[tokens.length - 2].value === "for")
        ),
      );
      parenStack.push(stmtHeader);
      pushToken({ type: "punct", value: "(" });
      i++;
      continue;
    }
    if (ch === ")") {
      const stmtHeader = parenStack.pop() || false;
      pushToken({ type: "punct", value: ")", stmtHeader });
      i++;
      continue;
    }
    if (ch === "{") {
      if (templateStack.length > 0) templateStack[templateStack.length - 1]++;
      const prev = tokens[tokens.length - 1];
      braceStack.push(isObjectLiteralStart(prev));
      pushToken({ type: "punct", value: "{" });
      i++;
      continue;
    }
    if (ch === "}") {
      if (templateStack.length > 0) templateStack[templateStack.length - 1]--;
      const isExpr = braceStack.pop() || false;
      pushToken({ type: "punct", value: "}", isBlock: !isExpr });
      i++;
      continue;
    }
    const four = code.slice(i, i + 4);
    if (FOUR_CHAR_PUNCT.has(four)) { pushToken({ type: "punct", value: four }); i += 4; continue; }
    const three = code.slice(i, i + 3);
    if (THREE_CHAR_PUNCT.has(three)) { pushToken({ type: "punct", value: three }); i += 3; continue; }
    const two = code.slice(i, i + 2);
    if (TWO_CHAR_PUNCT.has(two)) { pushToken({ type: "punct", value: two }); i += 2; continue; }
    pushToken({ type: "punct", value: ch });
    i++;
  }
  return tokens;
}

function canEndExpression(tok) {
  if (!tok) return false;
  if (tok.type === "num" || tok.type === "str" || tok.type === "tpl" || tok.type === "regex") return true;
  if (tok.type === "id") return !EXPR_PREFIX_KEYWORDS.has(tok.value);
  return tok.value === ")" || tok.value === "]" || tok.value === "}" || tok.value === "++" || tok.value === "--";
}

function continuesExpression(tok) {
  if (!tok) return false;
  if (tok.type === "tpl" || tok.type === "tpl_head") return true;
  if (tok.type === "id") return tok.value === "in" || tok.value === "instanceof";
  return tok.type === "punct" && CONT_PUNCT.has(tok.value);
}

export function freeIdentifiers(code) {
  const toks = tokenize(code);
  const topScope = new Set();
  const scopes = [topScope];
  const free = new Set();

  const isBound = name => scopes.some(scope => scope.has(name));

  function findMatch(idx, open, close) {
    let depth = 0;
    for (let j = idx; j < toks.length; j++) {
      if (toks[j].type === "punct" && toks[j].value === open) depth++;
      else if (toks[j].type === "punct" && toks[j].value === close) {
        depth--;
        if (depth === 0) return j;
      }
    }
    return toks.length - 1;
  }

  function findNextCommaAtDepth0(start, end) {
    let d = 0;
    for (let j = start; j < end; j++) {
      const v = toks[j].type === "punct" ? toks[j].value : "";
      if (v === "(" || v === "[" || v === "{" || v === "${") d++;
      else if (v === ")" || v === "]" || v === "}" || v === "}$") d--;
      else if (v === "," && d === 0) return j;
    }
    return end;
  }

  function scanBindingPattern(start, end, targetScope, scanDefaults, fnScope) {
    let i = start;
    while (i < end) {
      const t = toks[i];
      if (t.type === "punct" && t.value === "...") { i++; continue; }
      if (t.type === "punct" && t.value === "{") {
        const close = findMatch(i, "{", "}");
        scanObjectPattern(i + 1, close, targetScope, scanDefaults, fnScope);
        i = close + 1;
        continue;
      }
      if (t.type === "punct" && t.value === "[") {
        const close = findMatch(i, "[", "]");
        scanBindingPattern(i + 1, close, targetScope, scanDefaults, fnScope);
        i = close + 1;
        continue;
      }
      if (t.type === "id" && !JS_KEYWORDS.has(t.value)) {
        targetScope.add(t.value);
        i++;
        if (i < end && toks[i].type === "punct" && toks[i].value === "=") {
          const exprEnd = findNextCommaAtDepth0(i + 1, end);
          if (scanDefaults) scanRange(i + 1, exprEnd, fnScope);
          i = exprEnd;
        }
        continue;
      }
      if (t.type === "punct" && t.value === "=") {
        const exprEnd = findNextCommaAtDepth0(i + 1, end);
        if (scanDefaults) scanRange(i + 1, exprEnd, fnScope);
        i = exprEnd;
        continue;
      }
      i++;
    }
  }

  function scanObjectPattern(start, end, targetScope, scanDefaults, fnScope) {
    let i = start;
    while (i < end) {
      const t = toks[i];
      if (t.type === "punct" && t.value === "...") {
        i++;
        if (i < end && toks[i].type === "id") { targetScope.add(toks[i].value); i++; }
        continue;
      }
      if (t.type === "punct" && t.value === "[") {
        const close = findMatch(i, "[", "]");
        if (scanDefaults) scanRange(i + 1, close, fnScope);
        i = close + 1;
        if (i < end && toks[i].type === "punct" && toks[i].value === ":") {
          const valEnd = findNextCommaAtDepth0(i + 1, end);
          scanBindingPattern(i + 1, valEnd, targetScope, scanDefaults, fnScope);
          i = valEnd;
        }
        continue;
      }
      if ((t.type === "id" || t.type === "str" || t.type === "num") && toks[i + 1]?.type === "punct" && toks[i + 1].value === ":") {
        const valEnd = findNextCommaAtDepth0(i + 2, end);
        scanBindingPattern(i + 2, valEnd, targetScope, scanDefaults, fnScope);
        i = valEnd;
        continue;
      }
      if (t.type === "id" && !JS_KEYWORDS.has(t.value)) {
        targetScope.add(t.value);
        i++;
        if (i < end && toks[i].type === "punct" && toks[i].value === "=") {
          const exprEnd = findNextCommaAtDepth0(i + 1, end);
          if (scanDefaults) scanRange(i + 1, exprEnd, fnScope);
          i = exprEnd;
        }
        continue;
      }
      i++;
    }
  }

  function findVarInitEnd(start, end) {
    let d = 0;
    let j = start;
    while (j < end) {
      const tk = toks[j];
      if (d === 0 && j > start && tk.newlineBefore && canEndExpression(toks[j - 1]) && !continuesExpression(tk)) {
        return j;
      }
      if (tk.type === "punct") {
        if (tk.value === "(" || tk.value === "[" || tk.value === "{" || tk.value === "${") d++;
        else if (tk.value === ")" || tk.value === "]" || tk.value === "}" || tk.value === "}$") {
          if (d === 0) break;
          d--;
        } else if (d === 0 && (tk.value === "," || tk.value === ";")) break;
      }
      j++;
    }
    return j;
  }

  function scanVarDecl(start, end, targetScope, scanInits, fnScope) {
    let i = start;
    while (i < end) {
      let patEnd = i;
      let d = 0;
      while (patEnd < end) {
        const tk = toks[patEnd];
        if (tk.type === "punct") {
          if (tk.value === "(" || tk.value === "[" || tk.value === "{" || tk.value === "${") d++;
          else if (tk.value === ")" || tk.value === "]" || tk.value === "}" || tk.value === "}$") {
            if (d === 0) break;
            d--;
          } else if (d === 0 && (tk.value === "=" || tk.value === "," || tk.value === ";")) break;
        } else if (d === 0 && tk.type === "id" && (tk.value === "in" || tk.value === "of")) break;
        patEnd++;
      }
      scanBindingPattern(i, patEnd, targetScope, scanInits, fnScope);
      if (patEnd >= end) return end;
      const sep = toks[patEnd];
      if (sep.type === "punct" && sep.value === "=") {
        const initEnd = findVarInitEnd(patEnd + 1, end);
        if (scanInits) scanRange(patEnd + 1, initEnd, fnScope);
        if (initEnd < end && toks[initEnd].type === "punct" && toks[initEnd].value === ",") {
          i = initEnd + 1;
          continue;
        }
        return initEnd < end && toks[initEnd].type === "punct" && toks[initEnd].value === ";" ? initEnd + 1 : initEnd;
      }
      if (sep.type === "punct" && sep.value === ",") { i = patEnd + 1; continue; }
      if (sep.type === "punct" && sep.value === ";") return patEnd + 1;
      return patEnd;
    }
    return end;
  }

  function hoistDecls(start, end, blockScope, fnScope) {
    let depth = 0;
    for (let i = start; i < end; i++) {
      const t = toks[i];
      if (t.type === "punct") {
        if (t.value === "." || t.value === "?.") {
          if (i + 1 < end && toks[i + 1].type === "id") i++;
          continue;
        }
        if (t.value === "{" || t.value === "(" || t.value === "[" || t.value === "${") depth++;
        else if (t.value === "}" || t.value === ")" || t.value === "]" || t.value === "}$") depth--;
        continue;
      }
      if (depth !== 0) continue;
      if (t.type === "id" && (t.value === "function" || t.value === "class")) {
        let j = i + 1;
        if (t.value === "function" && toks[j]?.type === "punct" && toks[j].value === "*") j++;
        if (j < end && toks[j].type === "id" && !JS_KEYWORDS.has(toks[j].value)) blockScope.add(toks[j].value);
        continue;
      }
      if (t.type === "id" && (t.value === "const" || t.value === "let" || t.value === "var")) {
        const target = t.value === "var" ? fnScope : blockScope;
        i = scanVarDecl(i + 1, end, target, false, fnScope) - 1;
      }
    }
  }

  function scanObjectLiteral(start, end, fnScope) {
    let i = start;
    while (i < end) {
      const entryEnd = findNextCommaAtDepth0(i, end);
      if (i < entryEnd) {
        const t = toks[i];
        if (t.type === "punct" && t.value === "...") {
          scanRange(i + 1, entryEnd, fnScope);
        } else if (t.type === "punct" && t.value === "[") {
          const close = findMatch(i, "[", "]");
          scanRange(i + 1, close, fnScope);
          if (close + 1 < entryEnd && toks[close + 1].type === "punct" && toks[close + 1].value === ":") {
            scanRange(close + 2, entryEnd, fnScope);
          } else {
            scanRange(close + 1, entryEnd, fnScope);
          }
        } else if ((t.type === "id" || t.type === "str" || t.type === "num") && toks[i + 1]?.type === "punct" && toks[i + 1].value === ":") {
          scanRange(i + 2, entryEnd, fnScope);
        } else {
          let m = i;
          if (toks[m]?.type === "id" && (toks[m].value === "async" || toks[m].value === "get" || toks[m].value === "set") && m + 1 < entryEnd && toks[m + 1].type === "id") m++;
          if (toks[m]?.type === "punct" && toks[m].value === "*") m++;
          if (toks[m]?.type === "id" && toks[m + 1]?.type === "punct" && toks[m + 1].value === "(") {
            const pClose = findMatch(m + 1, "(", ")");
            if (pClose + 1 < entryEnd && toks[pClose + 1].type === "punct" && toks[pClose + 1].value === "{") {
              const bClose = findMatch(pClose + 1, "{", "}");
              const methodScope = new Set();
              scopes.push(methodScope);
              scanBindingPattern(m + 2, pClose, methodScope, true, methodScope);
              scanRange(pClose + 2, bClose, methodScope);
              scopes.pop();
            } else {
              scanRange(i, entryEnd, fnScope);
            }
          } else {
            scanRange(i, entryEnd, fnScope);
          }
        }
      }
      i = entryEnd + 1;
    }
  }

  function scanArrowBody(start, end, fnScope) {
    if (start < end && toks[start].type === "punct" && toks[start].value === "{") {
      const bClose = findMatch(start, "{", "}");
      scanRange(start + 1, bClose, fnScope);
      return bClose + 1;
    }
    let d = 0;
    let qDepth = 0;
    let j = start;
    while (j < end) {
      const tk = toks[j];
      if (d === 0 && j > start && tk.newlineBefore && canEndExpression(toks[j - 1]) && !continuesExpression(tk)) break;
      const v = tk.type === "punct" ? tk.value : "";
      if (v === "(" || v === "[" || v === "{" || v === "${") d++;
      else if (v === ")" || v === "]" || v === "}" || v === "}$") {
        if (d === 0) break;
        d--;
      } else if (d === 0) {
        if (v === "?") qDepth++;
        else if (v === ":") {
          if (qDepth === 0) break;
          qDepth--;
        } else if (v === "," || v === ";") break;
      }
      j++;
    }
    scanRange(start, j, fnScope);
    return j;
  }

  function findStatementEnd(start, end) {
    let d = 0;
    for (let j = start; j < end; j++) {
      const tk = toks[j];
      if (d === 0 && j > start && tk.newlineBefore && canEndExpression(toks[j - 1]) && !continuesExpression(tk)) {
        return j;
      }
      const v = tk.type === "punct" ? tk.value : "";
      if (v === "(" || v === "[" || v === "{" || v === "${") d++;
      else if (v === ")" || v === "]" || v === "}" || v === "}$") {
        if (d === 0) return j;
        d--;
      } else if (v === ";" && d === 0) return j + 1;
    }
    return end;
  }

  function scanRange(start, end, fnScope) {
    hoistDecls(start, end, scopes[scopes.length - 1], fnScope);
    let i = start;
    while (i < end) {
      const t = toks[i];
      const prev = i > 0 ? toks[i - 1] : null;
      const next = i + 1 < end ? toks[i + 1] : null;

      if (t.type === "punct" && (t.value === "." || t.value === "?.")) {
        if (next && next.type === "id") { i += 2; continue; }
        i++;
        continue;
      }

      if (t.type === "id" && (t.value === "break" || t.value === "continue")) {
        if (next && next.type === "id" && !next.newlineBefore) { i += 2; continue; }
        i++;
        continue;
      }

      if (t.type === "id" && !JS_KEYWORDS.has(t.value) && next?.type === "punct" && next.value === ":" &&
        (!prev || (prev.type === "punct" && (prev.value === ";" || prev.value === "{" || prev.value === "}")))) {
        i += 2;
        continue;
      }

      if (t.type === "id" && t.value === "function") {
        let j = i + 1;
        if (j < end && toks[j].type === "punct" && toks[j].value === "*") j++;
        let fnName = null;
        if (j < end && toks[j].type === "id") { fnName = toks[j].value; j++; }
        if (j < end && toks[j].type === "punct" && toks[j].value === "(") {
          const pClose = findMatch(j, "(", ")");
          const bOpen = pClose + 1;
          if (bOpen < end && toks[bOpen].type === "punct" && toks[bOpen].value === "{") {
            const bClose = findMatch(bOpen, "{", "}");
            const innerScope = new Set();
            if (fnName) innerScope.add(fnName);
            scopes.push(innerScope);
            scanBindingPattern(j + 1, pClose, innerScope, true, innerScope);
            scanRange(bOpen + 1, bClose, innerScope);
            scopes.pop();
            i = bClose + 1;
            continue;
          }
        }
        i++;
        continue;
      }

      if (t.type === "id" && t.value === "class") {
        let j = i + 1;
        const classScope = new Set();
        if (j < end && toks[j].type === "id" && toks[j].value !== "extends") { classScope.add(toks[j].value); j++; }
        if (j < end && toks[j].type === "id" && toks[j].value === "extends") {
          const bodyOpen = toks.findIndex((tk, idx) => idx > j && idx < end && tk.type === "punct" && tk.value === "{");
          if (bodyOpen > j) { scanRange(j + 1, bodyOpen, fnScope); j = bodyOpen; }
        }
        if (j < end && toks[j].type === "punct" && toks[j].value === "{") {
          const bClose = findMatch(j, "{", "}");
          scopes.push(classScope);
          scanObjectLiteral(j + 1, bClose, fnScope);
          scopes.pop();
          i = bClose + 1;
          continue;
        }
        i++;
        continue;
      }

      if (t.type === "id" && !JS_KEYWORDS.has(t.value) && next?.type === "punct" && next.value === "=>") {
        const arrowScope = new Set([t.value]);
        scopes.push(arrowScope);
        i = scanArrowBody(i + 2, end, arrowScope);
        scopes.pop();
        continue;
      }

      if (t.type === "punct" && t.value === "(") {
        const pClose = findMatch(i, "(", ")");
        if (pClose + 1 < end && toks[pClose + 1].type === "punct" && toks[pClose + 1].value === "=>") {
          const arrowScope = new Set();
          scopes.push(arrowScope);
          scanBindingPattern(i + 1, pClose, arrowScope, true, arrowScope);
          i = scanArrowBody(pClose + 2, end, arrowScope);
          scopes.pop();
          continue;
        }
      }

      if (t.type === "id" && t.value === "catch") {
        let j = i + 1;
        const catchScope = new Set();
        if (j < end && toks[j].type === "punct" && toks[j].value === "(") {
          const pClose = findMatch(j, "(", ")");
          scanBindingPattern(j + 1, pClose, catchScope, true, fnScope);
          j = pClose + 1;
        }
        if (j < end && toks[j].type === "punct" && toks[j].value === "{") {
          const bClose = findMatch(j, "{", "}");
          scopes.push(catchScope);
          scanRange(j + 1, bClose, fnScope);
          scopes.pop();
          i = bClose + 1;
          continue;
        }
        i++;
        continue;
      }

      if (t.type === "id" && t.value === "for") {
        let j = i + 1;
        if (j < end && toks[j].type === "id" && toks[j].value === "await") j++;
        if (j < end && toks[j].type === "punct" && toks[j].value === "(") {
          const pClose = findMatch(j, "(", ")");
          const forScope = new Set();
          scopes.push(forScope);
          scanRange(j + 1, pClose, fnScope);
          if (pClose + 1 < end && toks[pClose + 1].type === "punct" && toks[pClose + 1].value === "{") {
            const bClose = findMatch(pClose + 1, "{", "}");
            scanRange(pClose + 2, bClose, fnScope);
            scopes.pop();
            i = bClose + 1;
            continue;
          }
          const stmtEnd = findStatementEnd(pClose + 1, end);
          scanRange(pClose + 1, stmtEnd, fnScope);
          scopes.pop();
          i = stmtEnd;
          continue;
        }
      }

      if (t.type === "id" && (t.value === "const" || t.value === "let" || t.value === "var")) {
        const target = t.value === "var" ? fnScope : scopes[scopes.length - 1];
        i = scanVarDecl(i + 1, end, target, true, fnScope);
        continue;
      }

      if (t.type === "punct" && t.value === "{") {
        const bClose = findMatch(i, "{", "}");
        if (isObjectLiteralStart(prev)) {
          scanObjectLiteral(i + 1, bClose, fnScope);
        } else {
          scopes.push(new Set());
          scanRange(i + 1, bClose, fnScope);
          scopes.pop();
        }
        i = bClose + 1;
        continue;
      }

      if (t.type === "id" && !JS_KEYWORDS.has(t.value)) {
        if (!isBound(t.value) && !VM_BUILTINS.has(t.value)) free.add(t.value);
      }
      i++;
    }
  }

  scanRange(0, toks.length, topScope);
  return [...free].sort();
}

export function missingRunnerGlobals(code, context) {
  return freeIdentifiers(code).filter(name => !Object.hasOwn(context, name));
}

export function assertRunnerGlobals(code, context) {
  const missing = missingRunnerGlobals(code, context);
  if (missing.length) {
    throw new Error(
      `runTurn slice references runner global(s) missing from vm context: ${missing.join(", ")}. Add default(s) to test/runner/runner-globals.mjs (or pass an override).`,
    );
  }
}

export function runnerGlobals(
  {
    work = "/nonexistent/runner-drill",
    bus = join(work, ".agent-bus"),
    bin = join(work, "bin"),
    proj = "drill",
    agent = "kimi",
    persona = agent,
    driver = agent,
    maxMs = 10000,
    record = () => {},
  } = {},
  overrides = {},
) {
  const globals = {
    spawnSeat: (shell, options) => globals.spawnSync("/bin/bash", ["-c", shell], options),
    CREW_ADAPTER_VERSION,
    AGY_SEAT_COMMANDS,
    agyTurn,
    ROLE: "seat",
    chooseQuotaContinuation,
    loadQuotaCapabilities: () => ({}),
    machineConfig: {},
    mayAct: () => false,
    runCrewCommand: async () => { throw new Error("crew command not stubbed"); },
    continueExhaustedCard: async () => null,
    SEAT_ENV_FILE: "/nonexistent/seat-env/test.env",
    IN_SEAT_WORKTREE: false,
    balanceRows: async () => [],
    reasonWithBalances,
    cachedAccountIdentity: { provider: agent, subject: null, reason: `subject_unavailable:${agent}` },
    ...fs,
    ...classify,
    ...usage,
    ...fitness,
    join,
    randomUUID,
    redactKeys,
    reviveCommand,
    parseTurnTokens,
    cardRefs, leftBehind,
    withEnvFiles,
    projectCommitAuthor,
    applySeatCommitAuthor,
    seatSignalPrefix,
    setTimeout,
    shadowEnv,
    withSecretExports,
    resolveSecrets: () => ({}),
    writeTurnState: (a, p, patch) => writeTurnState(a, p, patch, bus),
    process: {
      env: drillEnv({ HOME: work, PATH: `${bin}:${process.env.PATH}` }),
      execPath: process.execPath,
      kill: process.kill.bind(process),
    },
    homedir: () => work,
    startSeatOutputRound: options => startSeatOutputRound({ ...options, home: work }),
    hostId: () => "Workstation-A",
    gitOut: () => "unchanged-head",
    api: async () => { throw new Error("stubbed api"); },
    registerStatus: record,
    latestBusEventId: async () => 0,
    busActivitySince: async () => false,
    busMessagesSince: async () => [],
    turnDelivered: () => false,
    listContainers: () => null,
    keptAtTurnEnd,
    markedEnv,
    stopTreeSync,
    newContainers,
    recordContainers,
    snapshotBeforeCut,
    DOCKERF: join(work, "docker-containers.json"),
    OC_DB: join(work, "absent-opencode.db"),
    OC_COMPACTION: null,
    OC_COMPACTION_WINDOW: 0,
    OC_SEAT_CONFIG: "",
    ocCompactionLogLine,
    opencodeSeatProfileEnv,
    ocSid: () => "",
    codexRelayFlags,
    codexSeatProfileFlags,
    claudeSeatProfileFlags,
    codexSessionId,
    geminiSessionId,
    parseEnvelope,
    describeTurn,
    costLine,
    runnerOption: () => "",
    composedTurn: ({ base = "" } = {}) => base,
    TIME_BOX_PROMPT: "",
    banner: record,
    log: record,
    cmuxStatus: record,
    herdrAgent: record,
    killWatchdog: record,
    spawn: () => ({ unref: record }),
    telemetry: record,
    spawnSync,
    AGENT: agent,
    PERSONA: persona,
    DRIVER: driver,
    PROJ: proj,
    SESSION: `${persona}:${proj}`,
    HUB: "http://127.0.0.1:1",
    EFFORT: null,
    EFFORT_FLAG: { flag: "", text: "" },
    effortForTurn: () => ({ flag: "", text: "", changed: false }),
    DIR: work,
    TURN_DIR: work,
    ERRF: join(work, "err.txt"),
    TRANSCRIPT_DIR: work,
    RUNNER_ID: "drill",
    MODEL: "",
    STATE_SCHEMA_FILE: "",
    TURN_MAX_MS: maxMs,
    TURN_CEILING_MS: 0,
    TURN_EXTEND_MS: 0,
    TURN_EXTENSIONS_MAX: 0,
    PRESENCE_MS: 60000,
    MACHINE_LABEL: "",
    BOOT_TS: Date.now(),
    seatBuildCacheEnv: env => env,
    TURN: 0,
    sid: "",
    inFollowUp: true,
    sessionCard: 0,
    cutChain: [],
    cardTokens: 0,
    cardCommits: 0,
    afterTurn,
    saveWipLogged: record,
    CAPCFG: { cap: 0 },
    capFreshTurn: 0,
    capHandoffs: {},
    capLogged: {},
    capArmed: null,
    capStepProcessed: () => 0,
    capDecision,
    capExhaustedNote,
    capHandoffPrompt,
    WD_CHILD: null,
    lastEnvelope: "",
    lastPermissionReject: null,
    lastEmptyOutput: false,
    lastTurnCut: false,
    lastTurnStalled: false,
    lastErrText: "",
    lastEmptyTurn: false,
    lastNoDelivery: false,
    lastNoDeliveryStatus: "",
    lastFailureTail: "",
  };
  return Object.assign(globals, overrides);
}

export function createRunnerContext(options = {}, overrides = {}) {
  return createContext(runnerGlobals(options, overrides));
}

export function evalRunTurn(context, code = `const cli = ${KIMI_CLI_SOURCE};\n${RUN_TURN_SOURCE}`) {
  assertRunnerGlobals(code, context);
  return runInContext(code, context);
}
