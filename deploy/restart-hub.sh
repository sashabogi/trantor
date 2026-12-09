#!/bin/bash
# Guarded production restart: an unhealthy durable writer means RAM contains the only current copy.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -d "$REPO_ROOT/hub" ]; then
  echo "REFUSED: $REPO_ROOT/hub is missing; deploy hub.mjs and hub/ together before restarting." >&2
  exit 1
fi

node "$REPO_ROOT/hub/startup-config.mjs"

FORCE=0
if [ "${1:-}" = "--force" ]; then
  FORCE=1
  shift
fi
if [ "$#" -ne 0 ]; then
  echo "usage: deploy/restart-hub.sh [--force]" >&2
  exit 2
fi

# The hub binds RELAY_HOST (the tailnet IP on a remote host, where 127.0.0.1 refuses), so the guard reads the
# same env the service does; RELAY_HUB_URL still overrides.
ENV_FILE="${RELAY_ENV_FILE:-$REPO_ROOT/deploy/hub.env}"
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  set -a; . "$ENV_FILE"; set +a
fi

while IFS= read -r -d '' MODULE; do
  node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    await import(pathToFileURL(process.argv[1]).href);
  ' "$MODULE"
done < <(find "$REPO_ROOT/hub" -type f -name '*.mjs' -print0)
echo "hub module imports resolved"

# Boot the hub once with the SERVICE's own environment (never a store the unit does not use) and
# refuse the restart if it cannot come up: a green unit-test suite booted a crash loop on 09-04.
UNIT_ENV="$(systemctl show trantor-hub -p Environment --value 2>/dev/null || true)"
# shellcheck disable=SC2086
if ! env $UNIT_ENV node "$REPO_ROOT/hub.mjs" --smoke; then
  echo "REFUSED: the hub does not boot with the service's environment (see the smoke output above); nothing was restarted." >&2
  exit 1
fi

HUB_URL="${RELAY_HUB_URL:-http://${RELAY_HOST:-127.0.0.1}:${RELAY_PORT:-4477}}"
HEALTH=""
if HEALTH="$(curl --fail --silent --show-error --max-time 5 "$HUB_URL/health")"; then
  REFUSAL="$(node --input-type=module -e '
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    let health;
    try { health = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { process.stdout.write("hub health response was not valid JSON"); process.exit(0); }
    const p = health.persist;
    if (!p || p.ok !== false) process.exit(0);
    const age = Number(p.failingSinceMs || 0);
    const span = age >= 60000 ? `${Math.floor(age / 60000)}m ${Math.floor((age % 60000) / 1000)}s` : `${Math.floor(age / 1000)}s`;
    process.stdout.write(`hub persistence has failed for ${span} (${Number(p.retries || 0)} retries): ${String(p.lastError || "unknown error")}. Restarting risks losing every state change since persistence stopped.`);
  ' <<<"$HEALTH")"
  if [ -n "$REFUSAL" ] && [ "$FORCE" -ne 1 ]; then
    echo "REFUSED: $REFUSAL" >&2
    echo "Resolve persistence first, or rerun with --force to accept the data-loss risk." >&2
    exit 1
  fi
  if [ -n "$REFUSAL" ]; then
    echo "WARNING: --force accepted: $REFUSAL" >&2
  fi
else
  echo "WARNING: $HUB_URL/health was unreachable; proceeding because no running hub state can be inspected." >&2
fi

systemctl restart trantor-hub
echo "restarted trantor-hub"
