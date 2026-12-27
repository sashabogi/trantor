import { gitProbe } from './git.mjs';
// Runs inside the administrator invitation, before handing the computer back to setup.
export const cltInstallScript = `
${gitProbe}
clt_run() (
  "$@" &
  clt_pid=$!
  trap 'kill "$clt_pid" 2>/dev/null || true; wait "$clt_pid" 2>/dev/null || true' EXIT
  trap 'exit 1' HUP INT TERM
  clt_seconds=0
  while kill -0 "$clt_pid" 2>/dev/null; do
    clt_seconds=$((clt_seconds + 1))
    [ "$clt_seconds" -lt 900 ] || exit 1
    sleep 1
  done
  wait "$clt_pid"
  clt_code=$?
  trap - EXIT
  exit "$clt_code"
)
if [ "$system" = Darwin ] && ! git_works >/dev/null 2>&1; then
  printf '%s\\n' 'Installing Apple Command Line Tools so this Mac can copy projects. This accepts the Apple license for them.'
  clt_marker=/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
  clt_owned=no
  if [ ! -e "$clt_marker" ] && [ ! -L "$clt_marker" ]; then
    (set -C; : > "$clt_marker") && clt_owned=yes
  fi
  # Only official Apple updates; no Git download or interactive installer dialog.
  clt_label=$(clt_run softwareupdate --list 2>/dev/null | sed -n 's/^[[:space:]]*[*-][[:space:]]*Label: \\(Command Line Tools.*\\)/\\1/p' | tail -1)
  if [ -n "$clt_label" ]; then
    clt_run softwareupdate --install "$clt_label" --agree-to-license || true
  fi
  if [ "$clt_owned" = yes ]; then rm -f "$clt_marker"; fi
  if ! git_works >/dev/null 2>&1; then
    printf '%s\\n' 'Git is still missing on this Mac. On this Mac, open Terminal, run xcode-select --install and click Install. Then try setup again.' >&2
  fi
fi
`;
