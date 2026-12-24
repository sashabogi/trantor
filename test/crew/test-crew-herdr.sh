#!/bin/bash
# herdr mux tests (card #5345, P0-B): every drill runs the REAL crew.sh against a temp HOME with a
# STUB herdr (counter-unique JSON ids, the capture-don't-predict contract of the real CLI), so the
# other mux paths (cmux/tmux/terminal) are proven untouched without herdr installed.

# The osascript stub CATS STDIN — every crew.sh invocation here carries </dev/null (#5345 hung-suite lesson).
set -u
# Same as test-crew.sh (#6228 bounce, 8c82e8e): scrub the RUNNER's identity badge or every dry
# spawn for testproj is refused as a badge mismatch. #13922: capture the REAL herdr socket FIRST
# (fail-closed reference), then scrub the herdr binding so drill envs resolve herdr under $TMP only.
REAL_SOCK="${TRANTOR_TEST_HERDR_REAL_SOCK:-${HERDR_SOCKET_PATH:-}}"
[ -n "$REAL_SOCK" ] || REAL_SOCK="$(command -v herdr >/dev/null 2>&1 && herdr status 2>/dev/null | sed -n 's/^ *socket: *//p' | head -1)"
[ -n "$REAL_SOCK" ] || REAL_SOCK="$HOME/.config/herdr/herdr.sock"
unset TRANTOR_ORCH TRANTOR_SEAT HERDR_ENV HERDR_PANE_ID HERDR_SOCKET_PATH HERDR_WORKSPACE_ID HERDR_TAB_ID RELAY_PROJECT RELAY_SESSION RELAY_AGENT TRANTOR_PROJECT
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CREW=("$(command -v node)" "$ROOT/bin/crew.mjs")
PASS=0; FAIL=0
ok(){ if eval "$2"; then PASS=$((PASS+1)); echo "  ✓ $1"; else FAIL=$((FAIL+1)); echo "  ✗ $1  [$2]"; fi; }

mkdir -p "$ROOT/.agent-bus-out"
TMP="$(mktemp -d "$ROOT/.agent-bus-out/crew-test.XXXXXX")"
export AGENT_BUS_DIR="$TMP/.agent-bus"
export RELAY_URL="http://127.0.0.1:1" CREW_HUB="http://127.0.0.1:1"
export TRANTOR_NO_KEYCHAIN=1
export GIT_CEILING_DIRECTORIES="$ROOT/.agent-bus-out"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/.agent-bus" "$TMP/fakebin" "$TMP/proj"
cat > "$TMP/fakebin/osascript" <<EOF
#!/bin/bash
cat >> "$TMP/osa.log" 2>/dev/null </dev/stdin
exit 0
EOF
cat > "$TMP/fakebin/tmux" <<EOF
#!/bin/bash
echo "tmux \$*" >> "$TMP/tmux.log"
case "\$1" in has-session) exit 1;; esac
exit 0
EOF
cat > "$TMP/fakebin/cmux" <<EOF
#!/bin/bash
echo "cmux \$*" >> "$TMP/cmux.log"
case "\$1" in ping) exit 0 ;; esac
exit 0
EOF
# stub herdr: logs every call; create/split print counter-unique JSON ids (the real CLI's
# capture-don't-predict contract); `workspace list` replays \$HERDR_LIVE_WS for the prune drills.
# A dry run of a real provider seat still needs that provider catalog: resolve_model falls back
# to the catalog head when no router answers (#6110) and refuses the opencode global default (#6068).
cat > "$TMP/fakebin/opencode" <<EOF
case "\$1 \$2" in
  "models zai-coding-plan") echo zai-coding-plan/glm-5.3-flash ;;
  "models qwen") echo qwen/qwen3.8-max ;;
  "models "*) echo "\$2/catalog-head" ;;
esac
exit 0
EOF
chmod +x "$TMP/fakebin/opencode"
# The router now seeds a registry on a fresh HOME (#14322), so it answers instead of failing; give it priced
# fixtures for the stub catalogs so dry runs still resolve a model for every provider seat.
mkdir -p "$TMP/.token-scrooge"
echo '{"glm-5.3-flash":{"coding":60,"cost_in":0.1,"cost_out":0.2},"qwen3.8-max":{"coding":76,"cost_in":2,"cost_out":6},"catalog-head":{"coding":60,"cost_in":0.1,"cost_out":0.2}}' > "$TMP/.token-scrooge/capabilities.json"
cat > "$TMP/fakebin/herdr" <<EOF
#!/bin/bash
typed=""   # the pane's shell reads the file the typed line names, and the file is gone
case "\$1 \$2 \$4" in "pane run . "*) typed="\${4#. }" ;; esac
if [ -n "\$typed" ]; then echo "herdr pane run \$3 \$(tail -n +2 "\$typed" | tr '\n' ';')" >> "$TMP/herdr.log"; rm -f "\$typed"
else echo "herdr \$*" >> "$TMP/herdr.log"; fi
case "\$1" in
  workspace) case "\$2" in
    create) N=\$(( \$(cat "$TMP/herdr.n" 2>/dev/null || echo 0) + 1 )); echo "\$N" > "$TMP/herdr.n"
            printf '{"result":{"workspace":{"workspace_id":"WS-%s"},"tab":{"tab_id":"T-%s"},"root_pane":{"pane_id":"P-%s"}}}\n' "\$N" "\$N" "\$N" ;;
    list)   if [ -n "\${HERDR_LIVE_WS:-}" ]; then printf '{"result":{"workspaces":[%s]}}' "\$HERDR_LIVE_WS"
            else printf '{"result":{"workspaces":[]}}'; fi ;;
  esac ;;
  pane) case "\$2" in
    split) N=\$(( \$(cat "$TMP/herdr.n" 2>/dev/null || echo 0) + 1 )); echo "\$N" > "$TMP/herdr.n"
           printf '{"result":{"pane":{"pane_id":"P-%s"}}}\n' "\$N" ;;
    rename) case "\$3" in P-DEAD) exit 1 ;; esac ;;   # a pane id that answers rename = alive (open's probe)
    run)    [ "\${HERDR_PANE_RUN_FAIL:-}" = "1" ] && exit 1 ;;
    list)   printf '{"result":{"panes":[%s]}}' "\${HERDR_LIVE_PANES:-}" ;;   # replays \$HERDR_LIVE_PANES (open's host pick)
    process-info)
            # \$HERDR_GHOST: comma-separated pane ids herdr still LISTS (and renames) but has no
            # terminal behind — the post-reboot shape of #7247: pane_not_found, exit 1.
            case ",\${HERDR_GHOST:-}," in *",\$4,"*) printf '{"error":{"code":"pane_not_found","message":"pane %s not found"},"id":"cli:pane:process_info"}' "\$4"; exit 1 ;; esac
            if [ -n "\${HERDR_PROCESS_INFO:-}" ]; then printf '%s' "\$HERDR_PROCESS_INFO"
            elif [ -f "$TMP/herdr.agents" ] && grep -qx "\$4" "$TMP/herdr.agents"; then
              printf '{"result":{"process_info":{"foreground_processes":[{"name":"claude","pid":123}]}}}'
            else printf '{"result":{"process_info":{"foreground_processes":[{"name":"zsh","pid":456}]}}}'; fi ;;
    read)   # #13970: liveness is a readable pane; a ghost (listed, no terminal) or dead id can't be read.
            case ",\${HERDR_GHOST:-},P-DEAD," in *",\$3,"*) printf '{"error":{"code":"pane_not_found","message":"pane %s not found"},"id":"cli:pane:read"}' "\$3"; exit 1 ;; esac
            printf 'ok\n' ;;
    report-agent) echo "\$3" >> "$TMP/herdr.agents" ;;   # a pane herdr now considers an agent
  esac ;;
  # Only panes that were REPORTED are agents. That is the real asymmetry: a pane can answer rename
  # while nothing runs inside it, which is what open's liveness probe has to catch.
  agent) case "\$2" in
    list) printf '{"result":{"agents":['
          if [ -f "$TMP/herdr.agents" ]; then
            sep=""
            while read -r pid; do [ -n "\$pid" ] || continue; printf '%s{"pane_id":"%s"}' "\$sep" "\$pid"; sep=","; done < "$TMP/herdr.agents"
          fi
          printf ']}}' ;;
  esac ;;
esac
exit 0
EOF
chmod +x "$TMP/fakebin/"*
# a PATH with NO herdr at all (opt-in-without-binary + cmux-default drills). The cmux stub is
# deliberate: have.cmux also checks /Applications/cmux.app (core.mjs), which exists on a dev Mac
# but not on the CI runner — without the stub the default dispatch lands on the tmux stub there
# and the "old cmux default" drill goes red runner-only (run 33992833649).
mkdir -p "$TMP/fakebin_noherdr"; cp "$TMP/fakebin/osascript" "$TMP/fakebin/tmux" "$TMP/fakebin/cmux" "$TMP/fakebin_noherdr/"
STATE="$TMP/.agent-bus/crew-windows.txt"
seed(){ printf '%b' "$1" > "$STATE"; }
rows(){ [ -f "$STATE" ] && wc -l < "$STATE" | tr -d ' ' || echo 0; }
has_row(){ [ -f "$STATE" ] && grep -qF "$1" "$STATE"; }
# The stub runs no shell, so what a real pane's shell does when its agent ends is done here (#17989).
agent_ended(){ rm -f "$TMP/.agent-bus/open-locks/testproj.launch"; }
nolog(){ [ ! -f "$TMP/herdr.log" ] || ! grep -q . "$TMP/herdr.log"; }

# #13922 fail closed: resolve the socket a drill env WOULD use (the herdr CLI's own order —
# HERDR_SOCKET_PATH, then $HOME/.config/herdr/herdr.sock) and refuse to run the suite at all if it
# is the box's REAL socket, by string or symlink alias. This aborts BEFORE any herdr call.
sock_resolves_to_real(){ # $1 = drill env HOME, $2 = drill env HERDR_SOCKET_PATH ("" = unset)
  local resolved="$2"
  [ -n "$resolved" ] || resolved="$1/.config/herdr/herdr.sock"
  [ "$resolved" = "$REAL_SOCK" ] && return 0
  [ -e "$resolved" ] && [ -e "$REAL_SOCK" ] && [ "$(readlink -f "$resolved" 2>/dev/null)" = "$(readlink -f "$REAL_SOCK" 2>/dev/null)" ]
}
if sock_resolves_to_real "$TMP" ""; then
  echo "FAIL CLOSED: the crew-herdr drill env (HOME=$TMP) resolves herdr to the REAL socket $REAL_SOCK — aborting before any herdr call" >&2
  exit 1
fi

echo "# herdr mux tests (CREW_MUX=herdr explicit opt-in)"

ok "fail-closed guard trips when an env would resolve the REAL socket" 'sock_resolves_to_real "$TMP" "$REAL_SOCK"'
if [ -e "$REAL_SOCK" ]; then
  ln -s "$REAL_SOCK" "$TMP/alias.sock"
  ok "fail-closed guard trips through a symlink alias of the real socket" 'sock_resolves_to_real "$TMP" "$TMP/alias.sock"'
  rm -f "$TMP/alias.sock"
fi
ok "the herdr these drills invoke is the STUB binary, not the box's" '[ -x "$TMP/fakebin/herdr" ] && [ "$(PATH="$TMP/fakebin:$PATH" command -v herdr)" = "$TMP/fakebin/herdr" ]'

# 1. opting in WITHOUT the binary → hard error + install hint; nothing spawned, nothing recorded
if (cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin_noherdr:/usr/bin:/bin" RELAY_PROJECT=testproj CREW_MUX=herdr "${CREW[@]}" up codex </dev/null >/dev/null 2>&1); then rc=0; else rc=1; fi
ok "CREW_MUX=herdr without herdr installed is a HARD error" '[ "$rc" = "1" ]'
OUT1="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin_noherdr:/usr/bin:/bin" RELAY_PROJECT=testproj CREW_MUX=herdr "${CREW[@]}" up codex </dev/null 2>&1)"
ok "the error says how to install herdr (user-local, no sudo)" 'echo "$OUT1" | grep -q "herdr is not installed"'
ok "failed opt-in records no state" '[ "$(rows)" = "0" ]'

# 2. opt-in ONLY: herdr on PATH but CREW_MUX unset → the default dispatch never invokes herdr
OUT2="$(cd "$TMP/proj" && CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex </dev/null 2>&1)"
# CONTRACT CHANGE (0.18.10): herdr is auto-preferred when its binary is present — it is the only
# backend the app's Workspace pane can render, and the opt-in default left every other project's
# crew invisible. With the stub herdr on PATH the un-opted default now selects herdr; forcing
# CREW_MUX=cmux restores the old dispatch; a PATH without herdr falls back to cmux on its own.
ok "default dispatch prefers herdr when the binary is present" 'echo "$OUT2" | grep -q "herdr"'
OUT2b="$(cd "$TMP/proj" && CREW_MUX=cmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex </dev/null 2>&1)"
ok "CREW_MUX=cmux still forces the old dispatch" 'echo "$OUT2b" | grep -q "seats tiled + sidebar status"'
OUT2c="$(cd "$TMP/proj" && CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin_noherdr:/usr/bin:/bin" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex </dev/null 2>&1)"
# Assert only that we landed on the cmux path without erroring. Which cmux integration answers is
# not this drill's business: the stub answers ping, so the socket-control path prints "seats tiled
# + sidebar status"; a machine without the stub's answer would print the AppleScript wording. Both
# carry "grouped in cmux" + "seats tiled" — pinning either wording made this red on main.
ok "no herdr on PATH -> the old cmux default, no error" 'echo "$OUT2c" | grep -q "grouped in cmux" && echo "$OUT2c" | grep -q "seats tiled"'

# 3. the tmux path is untouched by herdr's presence
rm -f "$TMP/herdr.log" "$TMP/tmux.log"
OUT3="$(cd "$TMP/proj" && CREW_MUX=tmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex glm </dev/null 2>&1)"
ok "tmux path still groups into the project session" 'echo "$OUT3" | grep -q "tmux new-session -d -s .trantor:testproj"'
ok "tmux path never invokes herdr" 'nolog'

# 4. CREW_MUX=herdr dry spawn: ONE workspace, root pane runs seat 1, RIGHT split for seat 2
rm -f "$TMP/herdr.log"
OUT4="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_HUB=http://10.7.7.7:4477 "${CREW[@]}" up codex glm </dev/null 2>&1)"
ok "announces the herdr grouping UI" 'echo "$OUT4" | grep -q "bringing up crew for testproj (herdr)"'
ok "creates ONE workspace labeled trantor:<project>" 'echo "$OUT4" | grep -q "herdr: workspace create (cwd" && echo "$OUT4" | grep -q "trantor:testproj"'
ok "seat 2 arrives via a RIGHT split off seat 1" 'echo "$OUT4" | grep -q "pane split %DRYT0 --direction right"'
ok "two seats spawned" '[ "$(echo "$OUT4" | grep -c "seat in herdr workspace")" = "2" ]'
# Without report-agent the pane is only a shell to herdr, `herdr agent attach` answers
# agent_not_found, and the app renders that error where the seat should be.
ok "each seat is reported to herdr as an agent (pane id FIRST, then flags)" 'echo "$OUT4" | grep -q "report-agent %DRYT0 --source crew --agent codex --state working"'
ok "the runner command rides pane run, hub binding baked in" 'echo "$OUT4" | grep -q "crew-runner\.mjs codex" && echo "$OUT4" | grep -q "RELAY_URL=http://10.7.7.7:4477"'
ok "herdr spawn summary names the workspace + scoped teardown" 'echo "$OUT4" | grep -q "crew grouped in herdr"'
ok "dry spawn does no bus verify" 'echo "$OUT4" | grep -q "dry run: no bus verify"'

# 5. grid tiling for 4 seats — same ceil(√N) doctrine as cmux: row 0 RIGHT, later rows DOWN
OUT5="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex glm deepseek kimi </dev/null 2>&1)"
ok "4-seat grid: seat 2 splits RIGHT from seat 1" 'echo "$OUT5" | grep -q "pane split %DRYT0 --direction right"'
ok "4-seat grid: seat 3 splits DOWN from seat 1" 'echo "$OUT5" | grep -q "pane split %DRYT0 --direction down"'
ok "4-seat grid: seat 4 splits DOWN from seat 2" 'echo "$OUT5" | grep -q "pane split %DRYT1 --direction down"'

# 6. replace-never-stack: a second up REUSES the newest tracked workspace; older stacks are closed.
#    Dry mode reads STATE read-only, so the board can be seeded (same contract as the cmux drills).
seed "testproj\therdrws\t__ws__\tWS-OLD\ntestproj\therdrws\t__ws__\tWS-NEW\n"
OUT6="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex glm </dev/null 2>&1)"
ok "re-up does NOT create a new workspace" '! echo "$OUT6" | grep -q "workspace create"'
ok "both seats land in the reused workspace" '[ "$(echo "$OUT6" | grep -c "reuse workspace WS-NEW")" = "2" ]'
ok "the older stacked workspace is closed" 'echo "$OUT6" | grep -q "herdr workspace close WS-OLD"'
ok "the reused workspace is NOT closed" '! echo "$OUT6" | grep -q "workspace close WS-NEW"'

# 6b. (#7285) the app's Resume recorded a SECOND herdrws row of the already-tracked live workspace;
#     the next up then read ids.at(-1) as reuse and ids.slice(0,-1) as stale — closing the
#     "duplicate", which WAS the live workspace, with the orchestrator's shell inside it. Dry repro
#     of exactly that state: up must dedupe, reuse once, and print NO workspace close at all.
seed "testproj\therdrws\t__ws__\tWS-LIVE\ntestproj\therdrws\t__ws__\tWS-LIVE\ntestproj\torch\t__orch__\tWS-LIVE:P-ORCH\n"
OUT6b="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex </dev/null 2>&1)"
ok "duplicate herdrws rows dedupe: the live workspace is reused" 'echo "$OUT6b" | grep -q "reuse workspace WS-LIVE"'
ok "…and never closed, not even as its own stale duplicate" '! echo "$OUT6b" | grep -q "workspace close WS-LIVE"'
ok "no stale-stacked close when every herdrws row is the live workspace" '! echo "$OUT6b" | grep -q "closing stale stacked"'

# 6c. the second guard (#7285): even a DISTINCT older workspace that hosts the tracked orch pane is
#     never closed — herdr pane ids embed their workspace, so the orch handle names its home.
seed "testproj\therdrws\t__ws__\tWS-ORCHHOME\ntestproj\therdrws\t__ws__\tWS-NEW\ntestproj\torch\t__orch__\tWS-ORCHHOME:P-ORCH\n"
OUT6c="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex </dev/null 2>&1)"
ok "a stale workspace hosting the orch pane is spared" '! echo "$OUT6c" | grep -q "workspace close WS-ORCHHOME"'
ok "…while the newest distinct workspace is still the reuse" 'echo "$OUT6c" | grep -q "reuse workspace WS-NEW"'

# 6d. the third layer (#7285): recordState refuses an exact duplicate, distinct rows still land
OUT6d="$(STATE6D="$TMP/state6d.txt" "${CREW[0]}" --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const mod = await import(pathToFileURL(process.argv[1]));
  const ctx = { dry: false, statePath: process.env.STATE6D };
  mod.recordState(ctx, "testproj", "herdrws", "__ws__", "WS-DUP");
  mod.recordState(ctx, "testproj", "herdrws", "__ws__", "WS-DUP");
  mod.recordState(ctx, "testproj", "herdrws", "__ws__", "WS-OTHER");
  process.stdout.write(mod.readRows(ctx).map(row => row.handle).join(","));
' "$ROOT/bin/crew/state.mjs" 2>&1)"
ok "recordState keeps ONE row for a twice-recorded fact" '[ "$OUT6d" = "WS-DUP,WS-OTHER" ]'

# 6e. the stray-closing loop (#7285): a live workspace labeled trantor:<project> with no state row
#     is "stray" — unless the tracked orch pane lives in it. Then it is the orchestrator's home:
#     adopt it, never close it. Real (non-dry) spawn so the second loop actually runs.
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log" "$TMP/herdr.agents"
seed "testproj\therdrws\t__ws__\tWS-TRACKED\ntestproj\torch\t__orch__\tWS-STRAY:P-ORCH\n"
PANES6E='{"pane_id":"P-ORCH","workspace_id":"WS-STRAY","cwd":"'"$TMP/proj"'"}'
HERDR_LIVE_WS='{"workspace_id":"WS-TRACKED","label":"trantor:testproj"},{"workspace_id":"WS-STRAY","label":"trantor:testproj"}' HERDR_LIVE_PANES="$PANES6E" \
HOME="$TMP" PATH="$TMP/fakebin:$PATH" SPAWN_STATE="$STATE" SPAWN_DIR="$TMP/proj" \
"${CREW[0]}" --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const { spawnHerdr } = await import(pathToFileURL(process.argv[1]));
  const ctx = { dry: false, project: "testproj", dir: process.env.SPAWN_DIR, statePath: process.env.SPAWN_STATE, have: { herdr: true }, env: process.env };
  spawnHerdr(ctx, ["codex"], agent => ({ agent, model: "" }), () => {});
' "$ROOT/bin/crew/herdr.mjs" >/dev/null 2>&1
ok "the orch-hosting stray workspace is adopted, never closed" '! grep -q "workspace close WS-STRAY" "$TMP/herdr.log" && has_row "testproj	herdrws	__ws__	WS-STRAY"'
ok "the seat lands in the adopted workspace, split off the orch pane" 'grep -q "herdr pane split P-ORCH --direction right --no-focus --cwd $TMP/proj" "$TMP/herdr.log"'

# 7. replace-in-place: re-upping a tracked seat replaces ITS pane (split off it, then close it)
seed "testproj\therdrws\t__ws__\tWS-NEW\ntestproj\therdr\tcodex\tTERM-1\n"
OUT7="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj RELAY_URL=http://127.0.0.1:1111 "${CREW[@]}" up codex </dev/null 2>&1)"
ok "second seat gets a distinct persona" 'echo "$OUT7" | grep -q "pane split for codex-2"'
ok "existing persona pane survives" '! echo "$OUT7" | grep -q "herdr pane close TERM-1"'

# 8. down is PROJECT-SCOPED for herdr rows — teardown reaches herdr regardless of CREW_MUX (you must
#    never need to remember the flag to tear a crew down)
seed "herdrproj\therdrws\t__ws__\tWS-A\nherdrproj\therdr\tcodex\tP-1\nherdrproj\therdr\tglm\tP-2\notherproj\therdrws\t__ws__\tWS-B\notherproj\therdr\tkimi\tP-9\n"
rm -f "$TMP/herdr.log"
HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=herdrproj CREW_NO_PROC_KILL=1 "${CREW[@]}" down </dev/null >/dev/null 2>&1
ok "whole-project down closes THIS project's workspace" '[ -f "$TMP/herdr.log" ] && grep -q "herdr workspace close WS-A" "$TMP/herdr.log"'
ok "whole-project down does NOT close another project's workspace" '! grep -q "WS-B" "$TMP/herdr.log"'
ok "this project's rows are gone" '! has_row "herdrproj"'
ok "the other project's rows survive" 'has_row "otherproj	herdr	kimi	P-9" && has_row "otherproj	herdrws	__ws__	WS-B"'

# 9. per-seat down: closes that seat's pane only; the workspace + sibling survive
seed "herdrproj\therdrws\t__ws__\tWS-A\nherdrproj\therdr\tcodex\tP-1\nherdrproj\therdr\tglm\tP-2\n"
rm -f "$TMP/herdr.log"
HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=herdrproj CREW_NO_PROC_KILL=1 "${CREW[@]}" down codex </dev/null >/dev/null 2>&1
ok "per-seat down closes that seat's pane" 'grep -q "herdr pane close P-1" "$TMP/herdr.log"'
ok "per-seat down does NOT close the workspace" '! grep -q "workspace close" "$TMP/herdr.log"'
ok "per-seat down keeps the sibling + workspace rows" 'has_row "herdrproj	herdr	glm	P-2" && has_row "herdrproj	herdrws	__ws__	WS-A"'

# 10. down --all --yes stays within this project
seed "herdrproj\therdrws\t__ws__\tWS-A\notherproj\therdrws\t__ws__\tWS-B\n"
rm -f "$TMP/herdr.log"
HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=herdrproj CREW_NO_PROC_KILL=1 "${CREW[@]}" down --all --yes </dev/null >/dev/null 2>&1
ok "down --all --yes closes only this project's herdr workspace" 'grep -q "herdr workspace close WS-A" "$TMP/herdr.log" && ! grep -q "herdr workspace close WS-B" "$TMP/herdr.log"'
ok "down --all --yes keeps the foreign workspace" '[ "$(rows)" = "1" ]'

# 11. prune under the opt-in validates herdr rows against LIVE workspace state — workspaces by id,
#     seat rows at WORKSPACE granularity (is a live workspace labeled trantor:<their project> up?),
#     the cmux 0.17.61 lesson generalized: never validate seats per pane.
seed "protest\therdrws\t__ws__\tWS-LIVE\nprotest\therdrws\t__ws__\tWS-DEAD\nprotest\therdr\tglm\tSURF-A\nprotest\therdr\tcodex\tSURF-B\nghostproj\therdr\tkimi\tSURF-C\n"
CREW_MUX=herdr HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=protest HERDR_LIVE_WS='{"workspace_id":"WS-LIVE","label":"trantor:protest"}' "${CREW[@]}" prune </dev/null >/dev/null 2>&1
ok "prune keeps the live workspace row" 'has_row "protest	herdrws	__ws__	WS-LIVE"'
ok "prune drops the dead workspace row" '! has_row "WS-DEAD"'
ok "prune keeps EVERY seat row of a live-workspace project" 'has_row "protest	herdr	glm	SURF-A" && has_row "protest	herdr	codex	SURF-B"'
ok "prune drops seat rows of a project with no live workspace" '! has_row "SURF-C"'

# 11b. prune also drops the rows of GHOST panes (listed by herdr, no terminal behind them, #7247)
#      while keeping a pane that merely hosts a shell: workspace first, then the one per-pane fact
#      herdr states plainly (process-info → pane_not_found).
seed "protest\therdrws\t__ws__\tWS-LIVE\nprotest\torch\t__orch__\tP-GHOST-ORCH\nprotest\therdr\tclaude\tP-GHOST-SEAT\nprotest\therdr\tglm\tSURF-SHELL\n"
CREW_MUX=herdr HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=protest HERDR_LIVE_WS='{"workspace_id":"WS-LIVE","label":"trantor:protest"}' HERDR_GHOST=P-GHOST-ORCH,P-GHOST-SEAT "${CREW[@]}" prune </dev/null >/dev/null 2>&1
ok "prune drops the ghost orch row" '! has_row "P-GHOST-ORCH"'
ok "prune drops the ghost seat row" '! has_row "P-GHOST-SEAT"'
ok "prune keeps a seat row whose pane still hosts a shell" 'has_row "protest	herdr	glm	SURF-SHELL"'
ok "prune keeps the live workspace row" 'has_row "protest	herdrws	__ws__	WS-LIVE"'

# 12. prune with NO herdr on PATH preserves herdr rows and cannot invoke the binary — the row-
# preservation invariant survives the auto-preference change; only the "never consults herdr while
# it is installed" claim died with the opt-in contract.
seed "protest\therdrws\t__ws__\tWS-LIVE\nprotest\therdr\tglm\tSURF-A\n"
rm -f "$TMP/herdr.log"
HOME="$TMP" PATH="$TMP/fakebin_noherdr:/usr/bin:/bin" RELAY_PROJECT=protest "${CREW[@]}" prune </dev/null >/dev/null 2>&1
ok "herdr-less prune keeps herdr rows" 'has_row "protest	herdr	glm	SURF-A" && has_row "protest	herdrws	__ws__	WS-LIVE"'
ok "herdr-less prune never invokes herdr" 'nolog'

# 12b. the split helper's optional cwd stays optional on the Node path. Import the helper directly;
#      the existing herdr stub records the exact argv and returns the same parsed pane id.
split_drill() {
  rm -f "$TMP/split.log"
  SPLIT_LOG="$TMP/split.log" "${CREW[0]}" --input-type=module -e '
    import { appendFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const mod = await import(pathToFileURL(process.argv[1]));
    const [pane, direction, cwd = ""] = process.argv.slice(2);
    const invoke = (_ctx, args) => {
      appendFileSync(process.env.SPLIT_LOG, `herdr ${args.join(" ")}\n`);
      return { stdout: `{"result":{"pane":{"pane_id":"P-SPLIT"}}}` };
    };
    process.stdout.write(mod.splitPane({ env: process.env }, pane, direction, cwd, invoke));
  ' "$ROOT/bin/crew/herdr.mjs" "$@"
}
OUT12b="$(LOG="$TMP/split.log" split_drill P-1 right 2>&1)"; rc12b=$?
ok "a two-argument split (seat spawn) survives set -u" '[ "$rc12b" = "0" ] && [ "$OUT12b" = "P-SPLIT" ]'
ok "…and asks herdr for a plain split, no --cwd" 'grep -q "^herdr pane split P-1 --direction right --no-focus$" "$TMP/split.log"'
OUT12c="$(LOG="$TMP/split.log" split_drill P-1 right /some/dir 2>&1)"
ok "a three-argument split carries --cwd" '[ "$OUT12c" = "P-SPLIT" ] && grep -q -- "--direction right --no-focus --cwd /some/dir$" "$TMP/split.log"'

# 13. `trantor open` (card #5396, W3-A): hosts the OPERATOR's claude as the `orchestrator · <project>`
#     pane in the crew workspace and prints its TARGET on stdout as ONE line. Dry mode: [dry] lines
#     + %DRY ids, exactly like the dry spawn drills.
seed ""
rc13=0
OUT13="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" open </dev/null 2>/dev/null)" || rc13=$?
ok "open exits 0" '[ "$rc13" = "0" ]'
ok "open prints the target as ONE stdout line" '[ "$(printf "%s\n" "$OUT13" | wc -l | tr -d " ")" = "1" ] && echo "$OUT13" | grep -q "^herdr:%DRYWS/%DRYORCH$"'
# A dry open must not touch STATE: record_state/_state_drop are no-ops under CREW_DRY_RUN, the
# same contract "failed opt-in records no state" and "herdr-less open records no state" rely on.
# Row recording is asserted for real against the herdr stub in drill 16.
ok "a dry open writes NO state" '[ "$(rows)" = "0" ]'

# 14. reattach, never stack: a second open prints the SAME target and spawns nothing new
OUT14="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "second open reattaches to the SAME target (exit 0)" '[ "$OUT14" = "$OUT13" ]'
# reattach-never-stack is asserted for real in drill 16 ("still exactly one orch row" plus the
# no-second-create pair). Dry mode writes no rows, so it cannot show stacking either way.
ok "a second dry open still writes NO state" '[ "$(rows)" = "0" ]'

# 15. open without herdr installed is a hard error (the pane host is not optional), recording nothing
seed ""
OUT15="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin_noherdr:/usr/bin:/bin" RELAY_PROJECT=testproj "${CREW[@]}" open </dev/null 2>&1)"; rc15=$?
ok "herdr-less open is a HARD error" '[ "$rc15" = "1" ] && echo "$OUT15" | grep -q "needs herdr"'
ok "herdr-less open records no state" '[ "$(rows)" = "0" ]'

# 16. open for real (stub): fresh workspace whose ROOT pane runs claude in the project dir
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log"; seed ""
OUT16="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "real open creates the crew workspace and prints its target" '[ "$OUT16" = "herdr:WS-1/P-1" ]'
ok "the orchestrator pane runs claude via pane run" 'grep -qE "herdr pane run P-1 printf .*; env .* claude" "$TMP/herdr.log"'
ok "the workspace is created in the project dir" 'grep -q "workspace create --cwd $TMP/proj --label trantor:testproj" "$TMP/herdr.log"'
ok "real open records the orch row" 'has_row "testproj	orch	__orch__	P-1"'
# ...and a second REAL open reattaches: no second create, no second claude
rm -f "$TMP/herdr.log"
OUT16b="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "second real open reattaches (same target, exit 0)" '[ "$OUT16b" = "herdr:WS-1/P-1" ]'
ok "second real open creates NO second workspace" '! grep -q "workspace create" "$TMP/herdr.log" 2>/dev/null'
ok "second real open runs NO second claude" '! grep -q "pane run" "$TMP/herdr.log" 2>/dev/null'
ok "still exactly one orch row" '[ "$(grep -c "	orch	" "$STATE")" = "1" ]'

# 17. reattach heals a STALE orch row: the tracked pane no longer answers rename → new pane, new row
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log"
seed "testproj	herdrws	__ws__	WS-9\ntestproj	orch	__orch__	P-DEAD\n"
# The host of that split is a pane INSIDE WS-9 (the project's own workspace), in the project dir —
# never the UI-focused pane, which lives wherever the operator is looking (#5396 seam: example-project-f's
# orchestrator opened in the trantor window twice, as a trantor twin). The focused pane here is foreign.
PANES17='{"pane_id":"P-FOCUS","workspace_id":"WS-OTHER","cwd":"/elsewhere","focused":true},{"pane_id":"P-HOST","workspace_id":"WS-9","cwd":"'"$TMP/proj"'"}'
OUT17="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj HERDR_LIVE_WS='{"workspace_id":"WS-9","label":"trantor:testproj"}' HERDR_LIVE_PANES="$PANES17" CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "stale orch pane is healed onto a fresh split (no re-stack of the dead one)" '[ "$OUT17" = "herdr:WS-9/P-1" ]'
ok "the healed pane runs claude" 'grep -qE "herdr pane run P-1 printf .*; env .* claude" "$TMP/herdr.log"'
ok "the split is hosted off a pane of the PROJECT workspace, in the project dir" 'grep -q "herdr pane split P-HOST --direction right --no-focus --cwd $TMP/proj" "$TMP/herdr.log"'
ok "the split never targets the UI-focused pane of another workspace" '! grep -qE "herdr pane split (P-FOCUS|--direction)" "$TMP/herdr.log"'
ok "the stale orch row is replaced, not duplicated" 'has_row "testproj	orch	__orch__	P-1" && ! has_row "P-DEAD"'
# ...and with NO live pane in the workspace, open refuses rather than guessing a host
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log"
seed "testproj	herdrws	__ws__	WS-9\ntestproj	orch	__orch__	P-DEAD\n"
OUT17b="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj HERDR_LIVE_WS='{"workspace_id":"WS-9","label":"trantor:testproj"}' HERDR_LIVE_PANES='{"pane_id":"P-FOCUS","workspace_id":"WS-OTHER","cwd":"/elsewhere","focused":true}' CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>&1)"; rc17b=$?
ok "a workspace with no live pane is a hard error, not a split off a foreign pane" '[ "$rc17b" = "1" ] && echo "$OUT17b" | grep -q "no live pane to host"'
ok "the live tracked workspace was reused, not recreated" '! grep -q "workspace create" "$TMP/herdr.log"'

# 17c. a GHOST orch pane (herdr restarted, kept the pane in its layout, lost the terminal, #7247):
#      rename still answers, process-info says pane_not_found. Reattach must
#      treat it as dead, and the host pick must skip it even though it is listed FIRST with the
#      project cwd (exactly how w2:p8 sat in front of the live panes of workspace w2).
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log"
seed "testproj	herdrws	__ws__	WS-9\ntestproj	orch	__orch__	P-GHOST\n"
PANES17c='{"pane_id":"P-GHOST","workspace_id":"WS-9","cwd":"'"$TMP/proj"'"},{"pane_id":"P-HOST","workspace_id":"WS-9","cwd":"'"$TMP/proj"'"}'
OUT17c="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj HERDR_LIVE_WS='{"workspace_id":"WS-9","label":"trantor:testproj"}' HERDR_LIVE_PANES="$PANES17c" HERDR_GHOST=P-GHOST CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>"$TMP/open17c.err")"; rc17c=$?
ok "a ghost orch pane is healed onto a fresh split (exit 0)" '[ "$rc17c" = "0" ] && [ "$OUT17c" = "herdr:WS-9/P-1" ]'
ok "the operator is told the pane had no terminal behind it" 'grep -q "no terminal behind it" "$TMP/open17c.err"'
ok "nothing is ever run in the ghost pane" '! grep -q "pane run P-GHOST" "$TMP/herdr.log"'
ok "the split is hosted off the LIVE pane, not the ghost listed before it" 'grep -q "herdr pane split P-HOST --direction right --no-focus --cwd $TMP/proj" "$TMP/herdr.log" && ! grep -q "pane split P-GHOST" "$TMP/herdr.log"'
ok "the ghost orch row is replaced, not duplicated" 'has_row "testproj	orch	__orch__	P-1" && ! has_row "P-GHOST" && [ "$(grep -c "	orch	" "$STATE")" = "1" ]'
# ...and when EVERY pane of the workspace is a ghost, open refuses rather than splitting a ghost
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log"
seed "testproj	herdrws	__ws__	WS-9\ntestproj	orch	__orch__	P-GHOST\n"
OUT17d="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj HERDR_LIVE_WS='{"workspace_id":"WS-9","label":"trantor:testproj"}' HERDR_LIVE_PANES="$PANES17c" HERDR_GHOST=P-GHOST,P-HOST CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>&1)"; rc17d=$?
ok "a workspace of ghost panes only is a hard error, never a split off a ghost" '[ "$rc17d" = "1" ] && echo "$OUT17d" | grep -q "no live pane to host" && ! grep -q "pane split" "$TMP/herdr.log"'

# 18. down SPARES the orch row: whole-project teardown closes seat panes only — the workspace (and
#     the operator's terminal inside it) survives, so a down typed INSIDE the orchestrator pane
#     cannot close the pane it was typed into.
seed "herdrproj	herdrws	__ws__	WS-A\nherdrproj	herdr	codex	P-1\nherdrproj	herdr	glm	P-2\nherdrproj	orch	__orch__	P-ORCH\notherproj	herdrws	__ws__	WS-B\notherproj	herdr	kimi	P-9\n"
rm -f "$TMP/herdr.log"
HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=herdrproj CREW_NO_PROC_KILL=1 "${CREW[@]}" down </dev/null >/dev/null 2>&1
ok "orch-hosted down closes THIS project's seat panes" 'grep -q "herdr pane close P-1" "$TMP/herdr.log" && grep -q "herdr pane close P-2" "$TMP/herdr.log"'
ok "orch-hosted down does NOT close the workspace" '! grep -q "workspace close" "$TMP/herdr.log"'
ok "orch-hosted down does NOT touch another project" '! grep -q "WS-B" "$TMP/herdr.log" && ! grep -q "P-9" "$TMP/herdr.log"'
ok "the orch row survives the teardown" 'has_row "herdrproj	orch	__orch__	P-ORCH"'
ok "the workspace row survives with it" 'has_row "herdrproj	herdrws	__ws__	WS-A"'
ok "the torn-down seats lose their rows" '! has_row "herdrproj	herdr	codex" && ! has_row "herdrproj	herdr	glm"'

# 19. down --all --yes also spares orch rows (uniform rule: never kill the operator's session)
seed "herdrproj	herdrws	__ws__	WS-A\nherdrproj	orch	__orch__	P-ORCH\notherproj	herdrws	__ws__	WS-B\notherproj	herdr	kimi	P-9\n"
rm -f "$TMP/herdr.log"
HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=herdrproj CREW_NO_PROC_KILL=1 "${CREW[@]}" down --all --yes </dev/null >/dev/null 2>&1
ok "down --all --yes spares foreign workspaces" '! grep -q "herdr workspace close WS-B" "$TMP/herdr.log"'
ok "down --all --yes spares the orch-hosting workspace" '! grep -q "workspace close WS-A" "$TMP/herdr.log"'
ok "down --all --yes leaves orch-less seats to their workspace close (no stray per-pane call)" '! grep -q "pane close P-9" "$TMP/herdr.log"'
ok "down --all --yes keeps the orch + its workspace rows" 'has_row "herdrproj	orch	__orch__	P-ORCH" && has_row "herdrproj	herdrws	__ws__	WS-A"'

# 20. prune validates orch rows at WORKSPACE granularity — same keep-when-unprovable doctrine as
#     seat rows: live while their project's crew workspace lives, dropped with it
seed "protest	herdrws	__ws__	WS-LIVE\nprotest	orch	__orch__	P-LIVE\nghostproj	orch	__orch__	P-GHOST\n"
CREW_MUX=herdr HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=protest HERDR_LIVE_WS='{"workspace_id":"WS-LIVE","label":"trantor:protest"}' "${CREW[@]}" prune </dev/null >/dev/null 2>&1
ok "prune keeps the orch row of a live-workspace project" 'has_row "protest	orch	__orch__	P-LIVE"'
ok "prune drops the orch row of a dead project" '! has_row "P-GHOST"'

# 19. persistence (card #5401). herdr keeps the PANE across an app quit and launchd keeps its
#     server across a reboot, but neither keeps the CONVERSATION — a pty that dies comes back
#     empty. So the project owns one claude session id and `open` resumes it.
echo ""
echo "The pane can die; the conversation should not:"
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log" "$TMP/herdr.agents"; seed ""
OUT19="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "a first open starts claude under an id WE chose" 'grep -qE "pane run P-1 printf .*; env .* claude --permission-mode default --session-id [0-9a-f-]{36}" "$TMP/herdr.log"'
ok "the launch leaves alt screen and mouse modes first (#17435)" 'grep -qF "pane run P-1 printf" "$TMP/herdr.log" && grep -qF "?1049l" "$TMP/herdr.log"'
# A herdr server started from inside a Claude session poisons every pane it spawns: the child
# marker turns transcript saving OFF, so --resume would have nothing to resume, and the
# messaging socket points the new session at the originating one's baton.
ok "the inherited child-session marker is stripped" 'grep -q "pane run P-1 printf .*; env .*-u CLAUDE_CODE_CHILD_SESSION" "$TMP/herdr.log"'
ok "…and so is the socket that would steal another session's baton" 'grep -q "pane run P-1 printf .*; env .*-u CLAUDE_CODE_MESSAGING_SOCKET" "$TMP/herdr.log"'
ok "the id is recorded against the project" 'grep -q "^testproj	" "$TMP/.agent-bus/orch-sessions.txt" 2>/dev/null'
SID19="$(cut -f2 < "$TMP/.agent-bus/orch-sessions.txt" 2>/dev/null | head -1)"
ok "the recorded id is the one claude was given" 'grep -q "claude --permission-mode default --session-id $SID19" "$TMP/herdr.log"'
ok "the orchestrator reports its own exact resume command" 'grep -q "pane report-agent-session P-1 --source crew --agent claude --agent-session-id $SID19 -- env .* claude --permission-mode default --resume $SID19" "$TMP/herdr.log"'
ok "the orchestrator never pins a lifecycle state (#17435)" '! grep -q "pane report-agent P-1 .*--state" "$TMP/herdr.log" && grep -q "pane release-agent P-1 --source crew --agent claude" "$TMP/herdr.log"'

# the pane outlives its claude: herdr still answers rename, but process-info shows only its shell
rm -f "$TMP/herdr.log" "$TMP/herdr.agents"; agent_ended
SLUG19="$(printf '%s' "$TMP/proj" | tr '/.' '--')"
mkdir -p "$TMP/.claude/projects/$SLUG19"; : > "$TMP/.claude/projects/$SLUG19/$SID19.jsonl"
OUT19b="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "an empty pane is refilled by RESUMING the conversation" 'grep -q "pane run P-1 printf .*; env .* claude --permission-mode default --resume $SID19" "$TMP/herdr.log"'
ok "…in the same pane, with no second workspace" '! grep -q "workspace create" "$TMP/herdr.log"'
ok "…and the project still has exactly one orch row" '[ "$(grep -c "	orch	" "$STATE")" = "1" ]'
ok "…and it mints no second session id" '[ "$(wc -l < "$TMP/.agent-bus/orch-sessions.txt")" -eq 1 ]'
ok "the reattach still prints the same target" '[ "$OUT19b" = "$OUT19" ]'

# The agent registry retires a dead process asynchronously. During that gap it still lists the
# pane, but process-info is already authoritative: a shell-only pane must be restarted.
rm -f "$TMP/herdr.log"; echo "P-1" > "$TMP/herdr.agents"; agent_ended
OUT19lag="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj HERDR_PROCESS_INFO='{"result":{"process_info":{"foreground_processes":[{"name":"zsh","pid":456}]}}}' CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "a lagging agent-list entry cannot hide a dead foreground process" 'grep -q "herdr pane process-info --pane P-1" "$TMP/herdr.log" && grep -qE "herdr pane run P-1 printf .*; env .* claude --permission-mode default --resume $SID19" "$TMP/herdr.log"'
ok "open never consults the lagging agent list during reattach" '! grep -q "herdr agent list" "$TMP/herdr.log"'

# A failed pane run is not a successful reattach: it must leave a loud nonzero result, and must
# not report a claude agent that never started.
rm -f "$TMP/herdr.log" "$TMP/herdr.agents"; agent_ended
OUT19fail="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj HERDR_PANE_RUN_FAIL=1 CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>&1)"; rc19fail=$?
ok "reattach fails loud when pane run fails" '[ "$rc19fail" = "1" ] && echo "$OUT19fail" | grep -q "could not start the orchestrator"'
ok "a failed pane run is never reported as a live agent" '! grep -q "pane report-agent" "$TMP/herdr.log"'

# a pane that IS running claude must be left strictly alone
rm -f "$TMP/herdr.log"; echo "P-1" > "$TMP/herdr.agents"
OUT19c="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "a LIVE orchestrator is reattached, never restarted" '! grep -q "pane run" "$TMP/herdr.log"'
ok "…and still reports the same target" '[ "$OUT19c" = "$OUT19" ]'

# 20. the HARNESS dial reaches the pane. A setting nobody can observe is not a setting, and this
#     one decides whether the operator's own session skips permission prompts.
echo ""
echo "The harness dial decides what claude the pane runs:"
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log" "$TMP/herdr.agents"; seed ""
OUT20="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" open </dev/null 2>&1)"
# #14563: a prompt dial must PIN the safe mode — bare `claude` inherits the machine's
# permissions.defaultMode (bypassPermissions), which is how a prompt project ran bypass.
ok "a fresh install PINS the safe permission mode" 'echo "$OUT20" | grep -q "claude --permission-mode default"'
ok "a fresh install does NOT skip permissions" '! echo "$OUT20" | grep -q "dangerously-skip-permissions"'
printf '{"defaults":{"harness":"bypass"}}' > "$TMP/.agent-bus/autonomy.json"
OUT20b="$(cd "$TMP/proj" && CREW_MUX=herdr CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" open </dev/null 2>&1)"
ok "turning the dial to bypass reaches the pane's command" 'echo "$OUT20b" | grep -q "claude --dangerously-skip-permissions"'
rm -f "$TMP/.agent-bus/autonomy.json"

# 21. a recorded thread that HANDED OFF is not resumed. Its conversation ended in a handoff that
#     waits for a successor; resuming the dead id replays the wrong thread (the #5396 handoff seam). Open
#     must start a FRESH id so the sessionstart hook can claim the baton and re-record the map.
echo ""
echo "A handed-off thread is not resumed:"
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log" "$TMP/herdr.agents"; seed ""
printf 'testproj\tDEAD-SID\n' > "$TMP/.agent-bus/orch-sessions.txt"
mkdir -p "$TMP/.claude/projects/$SLUG19"; : > "$TMP/.claude/projects/$SLUG19/DEAD-SID.jsonl"
# #11641: the thread ENDED in its handoff, so its transcript is as old as the handoff stamp
node -e 'require("fs").utimesSync(process.argv[1], 1700000000, 1700000000)' "$TMP/.claude/projects/$SLUG19/DEAD-SID.jsonl"
mkdir -p "$TMP/.agent-bus/handoffs"
printf '{"id":"testproj-1700000000","projectName":"testproj","session_id":"DEAD-SID","stamp":1700000000,"consumed":false}' > "$TMP/.agent-bus/handoffs/testproj-1700000000.json"
OUT21="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "open does NOT resume the handed-off thread" '! grep -q "claude --resume DEAD-SID" "$TMP/herdr.log"'
ok "open starts a FRESH session id instead" 'grep -qE "claude --permission-mode default --session-id [0-9a-f-]{36}" "$TMP/herdr.log"'
ok "the pane command carries the orchestrator badge" 'grep -q "TRANTOR_ORCH=testproj claude" "$TMP/herdr.log"'
ok "open itself does not rewrite the map (the hook is the writer)" 'grep -q "^testproj	DEAD-SID$" "$TMP/.agent-bus/orch-sessions.txt"'
# once the handoff is CONSUMED, the recorded thread is live again — resume as before
printf '{"id":"testproj-1700000000","projectName":"testproj","session_id":"DEAD-SID","stamp":1700000000,"consumed":true}' > "$TMP/.agent-bus/handoffs/testproj-1700000000.json"
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log" "$TMP/herdr.agents"; seed ""
OUT21b="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"
ok "a CONSUMED handoff does not block resuming" 'grep -q "claude --permission-mode default --resume DEAD-SID" "$TMP/herdr.log"'
rm -f "$TMP/.agent-bus/handoffs/testproj-1700000000.json"

# 22. `open A` from project B must not silently relocate and host A while the launching shell still
#     belongs to B. The 09-03 incident produced two orchestrators on one main this way: the explicit
#     argument and the inherited cwd/badge disagreed, and open trusted the argument alone.
echo ""
echo "A crossed cwd or pane badge cannot host another project's orchestrator:"
mkdir -p "$TMP/project-a" "$TMP/project-b" "$TMP/neutral"
git init -q "$TMP/project-a"
git init -q "$TMP/project-b"
rm -f "$TMP/herdr.log"; seed ""
OUT22="$(cd "$TMP/project-b" && HOME="$TMP" TRANTOR_DEV_ROOT="$TMP" PATH="$TMP/fakebin:$PATH" "${CREW[@]}" open project-a </dev/null 2>&1)"; rc22=$?
ok "open A from project B's cwd is a hard refusal" '[ "$rc22" = "1" ] && echo "$OUT22" | grep -q "cwd belongs to project .project-b., not .project-a."'
ok "the cwd refusal happens before herdr can host anything" 'nolog && [ "$(rows)" = "0" ]'
OUT22b="$(cd "$TMP/neutral" && HOME="$TMP" TRANTOR_DEV_ROOT="$TMP" TRANTOR_ORCH=project-b PATH="$TMP/fakebin:$PATH" "${CREW[@]}" open project-a </dev/null 2>&1)"; rc22b=$?
ok "open A from a pane badged B is a hard refusal" '[ "$rc22b" = "1" ] && echo "$OUT22b" | grep -q "badged for .project-b., not .project-a."'
ok "the badge refusal names the safe next action" 'echo "$OUT22b" | grep -q "target project.s shell"'

# 23. seat up uses a host inside the PROJECT workspace, even when every tracked seat and the
#     UI-focused pane live in another workspace. Each replacement inherits the project cwd, and
#     the foreign panes are closed rather than reused as split hosts (#6481).
echo ""
echo "Seat panes stay inside their project's workspace:"
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log" "$TMP/herdr.agents"
seed "testproj\therdrws\t__ws__\tWS-PROJECT\ntestproj\therdr\tcodex\tP-FOREIGN-1\ntestproj\therdr\tglm\tP-FOREIGN-2\ntestproj\therdr\tdeepseek\tP-FOREIGN-3\ntestproj\therdr\tkimi\tP-FOREIGN-4\n"
PANES23='{"pane_id":"P-FOCUS","workspace_id":"WS-OTHER","cwd":"/elsewhere","focused":true},{"pane_id":"P-HOST","workspace_id":"WS-PROJECT","cwd":"'"$TMP/proj"'"}'
HERDR_LIVE_WS='{"workspace_id":"WS-PROJECT","label":"trantor:testproj"}' HERDR_LIVE_PANES="$PANES23" \
HOME="$TMP" PATH="$TMP/fakebin:$PATH" SPAWN_STATE="$STATE" SPAWN_DIR="$TMP/proj" \
"${CREW[0]}" --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const { spawnHerdr } = await import(pathToFileURL(process.argv[1]));
  const ctx = {
    dry: false,
    project: "testproj",
    dir: process.env.SPAWN_DIR,
    statePath: process.env.SPAWN_STATE,
    have: { herdr: true },
    env: process.env,
  };
  spawnHerdr(ctx, ["codex", "glm", "deepseek", "kimi"], agent => ({ agent, model: "" }), () => {});
' "$ROOT/bin/crew/herdr.mjs" >/dev/null 2>&1
ok "focused-elsewhere drill creates all four replacement seats" '[ "$(grep -c "herdr pane split" "$TMP/herdr.log")" = "4" ]'
ok "the first seat splits from a pane in the project workspace" 'grep -q "herdr pane split P-HOST --direction right --no-focus --cwd $TMP/proj" "$TMP/herdr.log"'
ok "later seats split from the new project-local panes, never a foreign pane" 'grep -q "herdr pane split P-1 --direction right --no-focus --cwd $TMP/proj" "$TMP/herdr.log" && grep -q "herdr pane split P-2 --direction right --no-focus --cwd $TMP/proj" "$TMP/herdr.log" && grep -q "herdr pane split P-3 --direction right --no-focus --cwd $TMP/proj" "$TMP/herdr.log" && ! grep -qE "herdr pane split (P-FOCUS|P-FOREIGN)" "$TMP/herdr.log"'
ok "every foreign tracked seat is replaced and its state row removed" '[ "$(grep -c "herdr pane close P-FOREIGN" "$TMP/herdr.log")" = "4" ] && ! grep -q "P-FOREIGN" "$STATE"'

# 24. the last pane took its workspace with it; the record still names it (#17823).
echo ""
echo "A closed workspace on record does not block open:"
echo 0 > "$TMP/herdr.n"; rm -f "$TMP/herdr.log" "$TMP/herdr.agents"; seed "testproj\therdrws\t__ws__\tWS-CLOSED\n"
OUT24="$(cd "$TMP/proj" && HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj CREW_NO_PROC_KILL=1 "${CREW[@]}" open </dev/null 2>/dev/null)"; rc24=$?
ok "open makes a new workspace" '[ "$rc24" = "0" ] && [ "$OUT24" = "herdr:WS-1/P-1" ]'
ok "the closed one is off the record" '! grep -q "WS-CLOSED" "$STATE"'

echo ""
if [ "$FAIL" = "0" ]; then echo "ALL PASS ($PASS)"; else echo "$FAIL FAILED"; fi
exit $([ "$FAIL" = "0" ] && echo 0 || echo 1)
