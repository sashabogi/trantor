#!/bin/bash
# Sourced by setup.sh. Prints a node binary setup can rely on RIGHT NOW — the launchd plist
# resolves node at exec time, so nothing is baked into it. A Node manager path (nvm, fnm, volta)
# changes when the user switches versions and a Homebrew Cellar path dies on the next brew
# upgrade, so a system install wins. TRANTOR_NODE_CANDIDATES overrides the system locations.
pick_node() {
  local cur c
  cur="$(command -v node)"
  for c in ${TRANTOR_NODE_CANDIDATES:-/opt/homebrew/bin/node /usr/local/bin/node}; do
    if [ -x "$c" ]; then echo "$c"; return 0; fi
  done
  # #14646: a Homebrew Cellar path is versioned — `brew upgrade node` deletes it. Never bake one
  # into anything; treat it as no node at all so the caller fails loudly instead of silently later.
  case "$cur" in
    *"/Cellar/"*)
      echo "warning: node is at $cur, a versioned Homebrew Cellar path that the next brew upgrade deletes; install Node system-wide (brew install node)" >&2
      return 0;;
  esac
  [ -n "$cur" ] && echo "$cur"
  case "$cur" in
    *"/.nvm/"*|*"/.fnm/"*|*"/fnm_multishells/"*|*"/.volta/"*|*"/.asdf/"*|*"/.local/share/mise/"*)
      echo "warning: node is at $cur, a Node manager path that changes when you switch versions; install Node system-wide (brew install node) and re-run trantor setup if the hub stops starting" >&2;;
  esac
  return 0
}
