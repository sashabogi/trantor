#!/bin/bash
# trantor one-shot setup: hub service + config + CLI wiring + doctor.
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
. "$REPO/deploy/node-path.sh"
NODE="$(pick_node)"
[ -z "$NODE" ] && { echo "node >= 18 required"; exit 1; }
SETUP_FAILED=0
mkdir -p "$HOME/.agent-bus"
[ -f "$HOME/.agent-bus/config.json" ] || echo '{"url":"http://127.0.0.1:4477"}' > "$HOME/.agent-bus/config.json"
touch "$HOME/.agent-bus/.env"   # one place for provider API keys (e.g. DEEPSEEK_API_KEY=…)
if [ "$(uname)" = "Darwin" ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  HUB_LABEL="$("$NODE" "$REPO/lib/service-catalog.mjs" hub label)"
  PL="$HOME/Library/LaunchAgents/$HUB_LABEL.plist"
  # #14646: no node path is baked in — the plist's bash -c resolves node at exec time, so a
  # `brew upgrade node` cannot delete the binary out from under launchd.
  sed -e "s|__REPO__|$REPO|" "$REPO/deploy/com.trantor.hub.plist" > "$PL"
  launchctl bootout "gui/$(id -u)/$HUB_LABEL" 2>/dev/null || true
  # Retry a teardown race once; finish wiring but preserve the failure in the exit status.
  HUB_LOADED=1
  if ! launchctl bootstrap "gui/$(id -u)" "$PL" 2>/dev/null; then
    sleep 1
    launchctl bootout "gui/$(id -u)/$HUB_LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PL" 2>/dev/null \
      || HUB_LOADED=0
  fi
  if [ "$HUB_LOADED" -eq 1 ]; then
    echo "✓ hub service installed (starts at login, restarts on crash)"
  else
    echo "  launchd did not load the hub service; retry: trantor setup" >&2
    SETUP_FAILED=1
  fi
else
  echo "Linux: run the hub under systemd/tmux:  RELAY_PORT=4477 node $REPO/hub.mjs"
fi
# the economics engine — vendored in engine/, installed automatically (it IS the brain)
if [ -f "$REPO/engine/install.sh" ]; then
  echo "▸ installing the economics engine (routing + cost ledger)…"
  bash "$REPO/engine/install.sh" --no-setup \
    && echo "✓ economics engine installed" \
    || echo "  (engine install failed — Trantor still works; the Advisor runs without live pricing. Retry: trantor setup)"
  case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "  note: add ~/.local/bin to your PATH";; esac
fi
# Graft — local code-graph MCP tools every seat can call (token-saving retrieval; NanoNets, MIT).
# Installed here so connect (next) wires it into each CLI; the graph self-refreshes per query and
# is a no-op where a project has no index. Probed by BUILDING, not `command -v graft`: a bin link
# proves nothing about whether graft can parse (native bindings npm v12 no longer builds).
GRAFT_WAS_PRESENT=0
[ ! -e "$HOME/.graft" ] && [ ! -L "$HOME/.graft" ] || GRAFT_WAS_PRESENT=1
graft_works() {
  rc=0
  command -v graft >/dev/null 2>&1 || return 1
  d="$(mktemp -d 2>/dev/null)" || return 1
  printf 'export function graftProbe(n) {\n  return n;\n}\n' > "$d/probe.mjs" || rc=1
  if [ "$rc" -eq 0 ]; then
    ( cd "$d" && graft build . >/dev/null 2>&1 && graft skeleton probe.mjs . 2>/dev/null | grep -q graftProbe ) || rc=1
  fi
  rm -rf "$d"
  return "$rc"
}
if ! graft_works; then
  echo "▸ installing global npm package @nanonets/graft (code-graph tools)…"
  npm install -g @nanonets/graft >/dev/null 2>&1 || true
fi
if graft_works; then
  echo "✓ Graft installed"
elif command -v graft >/dev/null 2>&1; then
  echo "  (Graft is on PATH but cannot parse — almost certainly its native parsers were never built."
  echo "   npm v12 skips them by default. Fix: npm install -g @nanonets/graft --allow-scripts"
  echo "   Seats keep working without graft_* tools until then.)"
else
  echo "  (Graft install failed — seats keep working without graft_* tools; retry: npm install -g @nanonets/graft)"
fi

# A pre-existing Graft home belongs to its user. Record only state created by this setup.
if [ "$GRAFT_WAS_PRESENT" -eq 0 ] && [ -d "$HOME/.graft" ] && [ ! -L "$HOME/.graft" ]; then
  "$NODE" --input-type=module -e 'import {writeFileSync} from "node:fs"; import {join} from "node:path"; const home=process.env.HOME; writeFileSync(join(home,".agent-bus/setup-graft.json"),JSON.stringify({version:1,path:join(home,".graft"),createdBy:"trantor setup"}),{mode:0o600});'
fi

"$NODE" "$REPO/bin/connect.mjs"
if [ "$(uname)" = "Darwin" ]; then
  echo "▸ installing com.trantor.wake-nudge (no model; wakes local idle Claude sessions)"
  "$NODE" "$REPO/bin/wake-nudge.mjs" setup || SETUP_FAILED=1
else
  echo "Idle-session wake service: macOS only; not installed on Linux."
fi
echo
"$NODE" "$REPO/bin/doctor.mjs" || true
echo
echo "Next: claude plugin marketplace add sashabogi/trantor && claude plugin install trantor"
echo "Then: open Claude Code in any project and say \"fire up the crew\""
exit "$SETUP_FAILED"
