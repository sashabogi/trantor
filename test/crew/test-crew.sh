#!/bin/bash
# Teardown stays scoped to the selected project and persona; exercise real CLI code with stub multiplexers.
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CREW=("$(command -v node)" "$ROOT/bin/crew.mjs")
PASS=0; FAIL=0
ok(){ if eval "$2"; then PASS=$((PASS+1)); echo "  ✓ $1"; else FAIL=$((FAIL+1)); echo "  ✗ $1  [$2]"; fi; }

# Scrub the parent runner identity so cross-project guard checks use only the drill environment (#6228).
unset TRANTOR_ORCH TRANTOR_SEAT HERDR_ENV HERDR_PANE_ID RELAY_PROJECT RELAY_SESSION RELAY_AGENT TRANTOR_PROJECT

mkdir -p "$ROOT/.agent-bus-out"
TMP="$(mktemp -d "$ROOT/.agent-bus-out/crew-test.XXXXXX")"
export AGENT_BUS_DIR="$TMP/.agent-bus"
export RELAY_URL="http://127.0.0.1:1"
export TRANTOR_NO_KEYCHAIN=1
export GIT_CEILING_DIRECTORIES="$ROOT/.agent-bus-out"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/.agent-bus" "$TMP/fakebin"
# osascript records calls and consumes stdin; every invocation must receive /dev/null to avoid a blocked drill.
cat > "$TMP/fakebin/osascript" <<EOF
#!/bin/bash
cat >> "$TMP/osa.log" 2>/dev/null </dev/stdin
exit 0
EOF
# stub tmux: record kills, always succeed; has-session says "no" so nothing is considered alive.
cat > "$TMP/fakebin/tmux" <<EOF
#!/bin/bash
echo "tmux \$*" >> "$TMP/tmux.log"
case "\$1" in has-session) exit 1;; esac
exit 0
EOF
chmod +x "$TMP/fakebin/osascript" "$TMP/fakebin/tmux"
# stub cmux: log every socket call so we can assert teardown scoping; `ping` succeeds so _cmux_ok picks the
# socket path (not the AppleScript fallback).
cat > "$TMP/fakebin/cmux" <<EOF
#!/bin/bash
echo "cmux \$*" >> "$TMP/cmux.log"
case "\$1" in ping) exit 0 ;; esac
exit 0
EOF
chmod +x "$TMP/fakebin/cmux"
# Provider-seat launches resolve a concrete model before opening any pane. Keep the launcher tests
# hermetic: these stubs model the provider catalogs and router without touching user config/network.
cat > "$TMP/fakebin/opencode" <<'EOF'
#!/bin/bash
case "$2" in
  zai-coding-plan) echo zai-coding-plan/glm-test ;;
  deepseek) echo deepseek/deepseek-test ;;
  qwen) echo qwen/qwen-test ;;
esac
EOF
cat > "$TMP/fakebin/python3" <<'EOF'
#!/bin/bash
case "$*" in
  *"zai-coding-plan/glm-test"*) echo '{"qualified":"zai-coding-plan/glm-test"}' ;;
  *"deepseek/deepseek-test"*) echo '{"qualified":"deepseek/deepseek-test"}' ;;
  *"qwen/qwen-test"*) echo '{"qualified":"qwen/qwen-test"}' ;;
  *) exec /usr/bin/python3 "$@" ;;
esac
EOF
chmod +x "$TMP/fakebin/opencode" "$TMP/fakebin/python3"
# a second stub dir WITHOUT tmux, to exercise the Terminal-window fallback path
mkdir -p "$TMP/fakebin_notmux"
cp "$TMP/fakebin/osascript" "$TMP/fakebin/opencode" "$TMP/fakebin/python3" "$TMP/fakebin_notmux/"
STATE="$TMP/.agent-bus/crew-windows.txt"
seed(){ printf '%b' "$1" > "$STATE"; }
rows(){ [ -f "$STATE" ] && wc -l < "$STATE" | tr -d ' ' || echo 0; }
has_row(){ [ -f "$STATE" ] && grep -qF "$1" "$STATE"; }
# CREW_NO_PROC_KILL: these tests seed REAL project names (example-project-a) — without the guard, the
# per-seat proc-kill sweep would pgrep live crew runners on the host machine during `npm test`.
downcmd(){ HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT="$1" CREW_HUB="http://127.0.0.1:1" CREW_NO_PROC_KILL=1 "${CREW[@]}" down "${@:2}" </dev/null; }

echo "# trantor crew teardown-scoping tests"

# A four-seat, two-project board + a legacy (project-less) row.
SEED="example-project-a\twin\tcodex\t100\nexample-project-a\twin\tglm\t101\nexample-nested\twin\tkimi\t200\nexample-nested\twin\tdeepseek\t201\n"

# 1. down scoped to example-project-a leaves example-nested's crew ALONE
seed "$SEED"
downcmd example-project-a >/dev/null 2>&1
ok "scoped down removes THIS project's rows" '! has_row "example-project-a"'
ok "scoped down KEEPS the other project's rows" 'has_row "example-nested	win	kimi	200" && has_row "example-nested	win	deepseek	201"'
ok "two example-nested rows survive" '[ "$(rows)" = "2" ]'

# 2. down --all stays within this project without --yes
seed "$SEED"
downcmd example-project-a --all >/dev/null 2>&1
ok "down --all without --yes stays project scoped" '[ "$(rows)" = "2" ] && has_row "example-nested"'

# 3. --yes does not widen the project scope
seed "$SEED"
downcmd example-project-a --all --yes >/dev/null 2>&1
ok "down --all --yes keeps the other project" '[ "$(rows)" = "2" ] && has_row "example-nested"'

# 4. per-seat: down <agent> removes only that seat
seed "$SEED"
downcmd example-project-a codex >/dev/null 2>&1
ok "per-seat down removes only that agent" '! has_row "example-project-a	win	codex	100"'
ok "per-seat down keeps the sibling seat" 'has_row "example-project-a	win	glm	101"'
ok "per-seat down keeps the other project intact" 'has_row "example-nested	win	kimi	200"'

# 5. legacy (project-less, pre-v3) rows are NOT swept by a project-scoped down — we can't prove they're ours,
#    and killing another project's crew is the exact bug we're fixing. Only confirmed --fleet reaches them.
seed "codex\t900\nglm\t901\nexample-nested\twin\tkimi\t200\n"
downcmd example-project-a >/dev/null 2>&1
ok "scoped down does NOT sweep legacy project-less rows" 'has_row "codex	900" && has_row "glm	901"'
ok "scoped down leaves foreign-project rows alone too" 'has_row "example-nested	win	kimi	200"'
seed "codex\t900\nglm\t901\nexample-nested\twin\tkimi\t200\n"
downcmd example-project-a --all --yes >/dev/null 2>&1
ok "down --all --yes preserves legacy rows" 'has_row "codex	900"'

# 6. tmux rows: whole-project down kills the session; another project's tmux session is untouched
seed "example-project-a\ttmux\tcodex\t%1\nexample-project-a\ttmux\tglm\t%2\nexample-project-a\tattach\t__win__\t300\nexample-nested\ttmux\tkimi\t%9\n"
rm -f "$TMP/tmux.log"
downcmd example-project-a >/dev/null 2>&1
ok "tmux whole-project down kills trantor:example-project-a" 'grep -q "kill-session -t trantor:example-project-a" "$TMP/tmux.log"'
ok "tmux down does NOT kill the other project's session" '! grep -q "kill-session -t trantor:example-nested" "$TMP/tmux.log"'
ok "the other project's tmux row survives STATE rewrite" 'has_row "example-nested	tmux	kimi	%9"'

# 7. unknown flag → usage + nonzero exit
seed "$SEED"
if HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=example-project-a "${CREW[@]}" down --bogus >/dev/null 2>&1; then rc=0; else rc=1; fi
ok "unknown flag is rejected (nonzero exit)" '[ "$rc" = "1" ]'
ok "unknown flag changes nothing" '[ "$(rows)" = "4" ]'

# 8. spawn dry-run forced to tmux → one grouped session, a named pane per seat, an attached window
OUT8="$(CREW_MUX=tmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex glm </dev/null 2>&1)"
ok "tmux spawn creates the project session" 'echo "$OUT8" | grep -q "tmux new-session -d -s .trantor:testproj"'
ok "tmux spawn adds a pane for the 2nd seat" 'echo "$OUT8" | grep -q "tmux split-window"'
ok "tmux spawn names panes by seat" 'echo "$OUT8" | grep -qi "select-pane .* -T"'
ok "tmux spawn attaches ONE Terminal window" 'echo "$OUT8" | grep -qi "would attach a Terminal window"'
ok "tmux spawn does no bus verify in dry mode" 'echo "$OUT8" | grep -q "dry run: no bus verify"'

# 9. spawn dry-run forced to Terminal fallback → per-agent windows + the hint
OUT9="$(CREW_MUX=terminal CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin_notmux:/usr/bin:/bin" RELAY_PROJECT=testproj "${CREW[@]}" up codex glm </dev/null 2>&1)"
ok "terminal fallback hints a multiplexer (cmux/tmux)" 'echo "$OUT9" | grep -qiE "install cmux|brew install tmux"'
ok "terminal fallback spawns per-agent windows" 'echo "$OUT9" | grep -qi "Terminal window for"'

# 10. cmux teardown scoping (SOCKET): whole-project down closes THIS project's workspace, not another's
seed "example-project-a\tcmuxws\t__ws__\tTAB-CH\nexample-project-a\tcmux\tcodex\tTERM-1\nexample-project-a\tcmux\tglm\tTERM-2\nexample-nested\tcmuxws\t__ws__\tTAB-BB\nexample-nested\tcmux\tkimi\tTERM-9\n"
rm -f "$TMP/cmux.log"
downcmd example-project-a >/dev/null 2>&1
ok "cmux down calls close-workspace on THIS project" '[ -f "$TMP/cmux.log" ] && grep -q "close-workspace --workspace TAB-CH" "$TMP/cmux.log"'
ok "cmux down does NOT close the other project's workspace" '! grep -q "TAB-BB" "$TMP/cmux.log" 2>/dev/null'
ok "the other project's cmux rows survive" 'has_row "example-nested	cmuxws	__ws__	TAB-BB" && has_row "example-nested	cmux	kimi	TERM-9"'
ok "this project's cmux rows are gone" '! has_row "example-project-a"'

# 11. cmux per-seat down → close-surface on one seat, keeps the workspace + siblings
seed "example-project-a\tcmuxws\t__ws__\tTAB-CH\nexample-project-a\tcmux\tcodex\tTERM-1\nexample-project-a\tcmux\tglm\tTERM-2\n"
rm -f "$TMP/cmux.log"
downcmd example-project-a codex >/dev/null 2>&1
ok "cmux per-seat down calls close-surface on that seat" 'grep -q "close-surface --surface TERM-1" "$TMP/cmux.log"'
ok "cmux per-seat down does NOT close the whole workspace" '! grep -q "close-workspace" "$TMP/cmux.log"'
ok "cmux per-seat down keeps the sibling seat + workspace" 'has_row "example-project-a	cmux	glm	TERM-2" && has_row "example-project-a	cmuxws	__ws__	TAB-CH"'

# 12. cmux SOCKET spawn dry-run → one workspace (new-workspace) + a split per extra seat
OUT12="$(CREW_MUX=cmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex glm deepseek </dev/null 2>&1)"
ok "cmux spawn creates ONE workspace via new-workspace" 'echo "$OUT12" | grep -q "cmux: new-workspace (cwd"'
ok "cmux spawn tiles extra seats via new-split" '[ "$(echo "$OUT12" | grep -c "cmux: new-split")" = "2" ]'
ok "cmux spawn reports the grouped workspace + sidebar status" 'echo "$OUT12" | grep -q "seats tiled + sidebar status"'

# 13. cmux GRID tiling: 4 seats = 2×2 — row 0 splits RIGHT off the previous column, row 1 splits DOWN
# from the pane directly above (surface-targeted, never focus-dependent; the old staircase regression)
OUT13="$(CREW_MUX=cmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex glm deepseek kimi </dev/null 2>&1)"
ok "cmux 4-seat grid: seat 2 splits RIGHT from seat 1" 'echo "$OUT13" | grep -q "new-split right --surface %DRYT0"'
ok "cmux 4-seat grid: seat 3 splits DOWN from seat 1" 'echo "$OUT13" | grep -q "new-split down --surface %DRYT0"'
ok "cmux 4-seat grid: seat 4 splits DOWN from seat 2" 'echo "$OUT13" | grep -q "new-split down --surface %DRYT1"'

# A second persona preserves live runners, including siblings with a shared directory prefix.
mkdir -p "$TMP/proj" "$TMP/proj2"
printf 'setInterval(() => {}, 1 << 30);\n' > "$TMP/crew-runner.mjs"
node "$TMP/crew-runner.mjs" codex "$TMP/proj"  & DECOY_SAME=$!
node "$TMP/crew-runner.mjs" glm   "$TMP/proj"  & DECOY_AGENT=$!
node "$TMP/crew-runner.mjs" codex "$TMP/proj2" & DECOY_PREFIX=$!
sleep 0.5
OUT14="$(cd "$TMP/proj" && CREW_MUX=cmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex </dev/null 2>&1)"
ok "second persona preserves the existing runner" '! echo "$OUT14" | grep -q "^\[dry\] kill -9 $DECOY_SAME "'
ok "the reap is not swallowed into the launcher string" '! echo "$OUT14" | grep -v "^\[dry\] kill -9" | grep -q "kill -9 $DECOY_SAME"'
ok "up does NOT reap a different agent on the same project" '! echo "$OUT14" | grep -q "kill -9 $DECOY_AGENT"'
ok "up does NOT reap the same agent in a prefix-named sibling dir" '! echo "$OUT14" | grep -q "kill -9 $DECOY_PREFIX"'
kill -9 "$DECOY_SAME" "$DECOY_AGENT" "$DECOY_PREFIX" 2>/dev/null
wait 2>/dev/null || true

# Reuse the tracked workspace while preserving existing persona panes.
seed "testproj\tcmuxws\t__ws__\tTAB-OLD\ntestproj\tcmuxws\t__ws__\tTAB-NEW\n"
OUT15="$(CREW_MUX=cmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex glm </dev/null 2>&1)"
ok "up on a tracked crew does NOT create a new workspace" '! echo "$OUT15" | grep -q "cmux: new-workspace"'
ok "up reuses the NEWEST tracked workspace" '[ "$(echo "$OUT15" | grep -c "reuse workspace TAB-NEW")" = "2" ]'
ok "up closes the older stacked workspace" 'echo "$OUT15" | grep -q "close-workspace TAB-OLD"'
ok "up does not close the workspace it reuses" '! echo "$OUT15" | grep -q "close-workspace TAB-NEW"'

# 16. replace-in-place: re-upping a seat that already has a pane replaces THAT pane (split off it,
# then close it) instead of adding a duplicate.
seed "testproj\tcmuxws\t__ws__\tTAB-NEW\ntestproj\tcmux\tcodex\tTERM-1\n"
OUT16="$(CREW_MUX=cmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex </dev/null 2>&1)"
ok "second seat gets a distinct persona" 'echo "$OUT16" | grep -q "new-split for codex-2"'
ok "existing persona pane survives" '! echo "$OUT16" | grep -q "close-surface TERM-1"'

# 17. prune validates cmux rows against the LIVE socket state — cmuxws rows by workspace uuid, seat
# rows at WORKSPACE granularity (is a live workspace named trantor:<their project> still up?). NOT
# per surface: list-pane-surfaces only returns the FIRST pane's surfaces, so a per-surface check
# reaped every split-created live seat's row (the 0.17.61 bug that stripped two live crews' rows).
mkdir -p "$TMP/fakebin_cmuxlive"
cp "$TMP/fakebin/osascript" "$TMP/fakebin_cmuxlive/osascript"
cat > "$TMP/fakebin_cmuxlive/cmux" <<'EOF'
#!/bin/bash
# quiet-wrapper passes CMUX_QUIET; args arrive verbatim
case "$1" in
  ping) exit 0 ;;
  workspace) [ "$2" = "list" ] && echo '{"workspaces":[{"ref":"workspace:1","id":"WS-LIVE","custom_title":"trantor:protest"}]}' ;;
esac
exit 0
EOF
chmod +x "$TMP/fakebin_cmuxlive/cmux"
seed "protest\tcmuxws\t__ws__\tWS-LIVE\nprotest\tcmuxws\t__ws__\tWS-DEAD\nprotest\tcmux\tglm\tSURF-A\nprotest\tcmux\tcodex\tSURF-B\nghostproj\tcmux\tkimi\tSURF-C\n"
CREW_MUX=cmux HOME="$TMP" PATH="$TMP/fakebin_cmuxlive:$PATH" RELAY_PROJECT=protest "${CREW[@]}" prune >/dev/null 2>&1
ok "prune keeps the live cmux workspace row" 'has_row "protest	cmuxws	__ws__	WS-LIVE"'
ok "prune drops the dead cmux workspace row" '! has_row "WS-DEAD"'
ok "prune keeps EVERY seat row of a live-workspace project (split seats too)" 'has_row "protest	cmux	glm	SURF-A" && has_row "protest	cmux	codex	SURF-B"'
ok "prune drops seat rows of a project with no live workspace" '! has_row "SURF-C"'

# Per-seat teardown uses the configured checkout, even when a sibling shares its directory prefix.
mkdir -p "$TMP/prj-x" "$TMP/prj-xy"
printf '{"projectsRoot":"%s"}\n' "$TMP" > "$TMP/.agent-bus/config.json"
node "$TMP/crew-runner.mjs" codex "$TMP/prj-x"  & DECOY_SEAT=$!
node "$TMP/crew-runner.mjs" codex "$TMP/prj-xy" & DECOY_OTHER=$!
sleep 0.5
seed "prj-x\tcmuxws\t__ws__\tTAB-P\nprj-x\tcmux\tcodex\tTERM-P\n"
OUT18="$(CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=prj-x "${CREW[@]}" down codex 2>&1)"
ok "per-seat down kills the seat's runner process" 'echo "$OUT18" | grep -q "^\[dry\] kill -9 $DECOY_SEAT "'
ok "per-seat down does NOT kill a prefix-named sibling project's runner" '! echo "$OUT18" | grep -q "kill -9 $DECOY_OTHER"'
ok "CREW_NO_PROC_KILL suppresses the proc sweep (test-suite guard)" '! CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=prj-x CREW_NO_PROC_KILL=1 "${CREW[@]}" down codex 2>&1 | grep -q "kill -9 $DECOY_SEAT"'
kill -9 "$DECOY_SEAT" "$DECOY_OTHER" 2>/dev/null
wait 2>/dev/null || true

# Project hub pins take precedence over an inherited RELAY_URL.
printf '{"url":"http://127.0.0.1:4477","hubs":{"testproj":"http://10.9.9.9:4477"}}' > "$TMP/.agent-bus/config.json"
OUT19="$(CREW_MUX=tmux CREW_DRY_RUN=1 HOME="$TMP" RELAY_URL=http://127.0.0.1:1111 PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex </dev/null 2>&1)"
ok "seat command bakes the PINNED hub (inherited RELAY_URL loses)" 'echo "$OUT19" | grep -q "RELAY_URL=http://10.9.9.9:4477"'
ok "the stale inherited hub never reaches a seat" '! echo "$OUT19" | grep -q "RELAY_URL=http://127.0.0.1:1111"'
ok "the binding is announced at launch" 'echo "$OUT19" | grep -q "hub for testproj: http://10.9.9.9:4477"'
OUT19B="$(CREW_MUX=tmux CREW_DRY_RUN=1 HOME="$TMP" CREW_HUB=http://10.8.8.8:4477 RELAY_URL=http://127.0.0.1:1111 PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex </dev/null 2>&1)"
ok "CREW_HUB override wins over the pin" 'echo "$OUT19B" | grep -q "RELAY_URL=http://10.8.8.8:4477"'
OUT19C="$(CREW_MUX=tmux CREW_DRY_RUN=1 HOME="$TMP" RELAY_URL=http://127.0.0.1:2222 PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=unpinnedproj "${CREW[@]}" up codex </dev/null 2>&1)"
ok "no pin -> inherited RELAY_URL still honored (test harness contract)" 'echo "$OUT19C" | grep -q "RELAY_URL=http://127.0.0.1:2222"'
rm -f "$TMP/.agent-bus/config.json"

# Exercise cross-project refusal and explicit policy links without contacting a live hub (#6228).
OUT20A="$(TRANTOR_ORCH=example-project-i CREW_TEST_POLICY_LINKS="" HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=example-project-f "${CREW[@]}" up codex </dev/null 2>&1)"; RC20A=$?
ok "badged shell into a DIFFERENT unlinked project refuses" '[ "$RC20A" != "0" ]'
ok "refusal names the badge and the target" 'echo "$OUT20A" | grep -q "badged for .example-project-i., not .example-project-f."'
ok "refusal prints the link command" 'echo "$OUT20A" | grep -q "trantor policy link example-project-i example-project-f"'

OUT20B="$(TRANTOR_ORCH=example-project-i CREW_TEST_POLICY_LINKS=example-project-i:example-project-f CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=example-project-f "${CREW[@]}" up codex </dev/null 2>&1)"; RC20B=$?
ok "badged shell into a LINKED project proceeds" '[ "$RC20B" = "0" ]'
ok "linked proceed announces the link, not a refusal" 'echo "$OUT20B" | grep -q "policy-linked — proceeding"'

OUT20C="$(CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=example-project-f "${CREW[@]}" up codex </dev/null 2>&1)"; RC20C=$?
ok "unbadged shell (no TRANTOR_ORCH/TRANTOR_SEAT) proceeds" '[ "$RC20C" = "0" ]'

mkdir -p "$TMP/example-project-f/.trantor"
echo '{"id":"example-project-f"}' > "$TMP/example-project-f/.trantor/project.json"
OUT20D="$(cd "$TMP/example-project-f" && TRANTOR_ORCH=example-project-f CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=example-project-f "${CREW[@]}" up codex </dev/null 2>&1)"; RC20D=$?
ok "badge matching the target project is not cross-project" '[ "$RC20D" = "0" ]'

# A parked named seat is restartable without allocating its next sibling.
seed "testproj\ttmux\tcodex-2\tpark-pane\tcodex\n"
cat > "$TMP/.agent-bus/park-codex-2-testproj.json" <<'EOF'
{"persona":"codex-2","project":"testproj","reason":"oom","until":9007199254740991}
EOF
OUT21="$(CREW_MUX=tmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex-2 </dev/null 2>&1)"; RC21=$?
ok "numbered parked seat resolves to its provider and restarts" '[ "$RC21" = "0" ]'
ok "revival preserves codex-2 identity" 'echo "$OUT21" | grep -q "codex-2" && ! echo "$OUT21" | grep -q "unknown provider"'
echo '{"machineLabel":"linuxbox"}' > "$TMP/.agent-bus/config.json"
OUT22="$(CREW_MUX=tmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up --machine linuxbox --as codex-2 codex </dev/null 2>&1)"; RC22=$?
ok "park notice --as command accepts occupied parked seat" '[ "$RC22" = "0" ]'
rm "$TMP/.agent-bus/park-codex-2-testproj.json"
OUT23="$(CREW_MUX=tmux CREW_DRY_RUN=1 HOME="$TMP" PATH="$TMP/fakebin:$PATH" RELAY_PROJECT=testproj "${CREW[@]}" up codex-2 </dev/null 2>&1)"; RC23=$?
ok "active unparked seat is not replaced" '[ "$RC23" != "0" ] && echo "$OUT23" | grep -q "already active"'

echo ""
if [ "$FAIL" = "0" ]; then echo "ALL PASS ($PASS)"; else echo "$FAIL FAILED"; fi
exit $([ "$FAIL" = "0" ] && echo 0 || echo 1)
