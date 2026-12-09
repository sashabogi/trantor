#!/usr/bin/env bash
# Prune old Postgres events while keeping task history. For PostgreSQL stores only.
# Set DATABASE_URL for a direct connection, or PG_CONTAINER/PG_USER/PG_DATABASE
# for a Docker database. RETENTION_DAYS defaults to 90.
set -euo pipefail

retention_days="${RETENTION_DAYS:-90}"
[[ "$retention_days" =~ ^[0-9]{1,6}$ ]] && ((10#$retention_days > 0)) || { echo 'RETENTION_DAYS must be a positive integer (at most six digits)' >&2; exit 2; }
cutoff_ms="$(RETENTION_DAYS="$retention_days" node -e 'process.stdout.write(String(Date.now() - Number(process.env.RETENTION_DAYS)*864e5))')"
sql="DELETE FROM events WHERE ts < ${cutoff_ms} AND type NOT IN ('created','moved','updated');"
if [[ -n "${DATABASE_URL:-}" ]]; then
  PGDATABASE="$DATABASE_URL" psql -v ON_ERROR_STOP=1 -c "$sql"
else
  docker exec "${PG_CONTAINER:-trantor-pg}" psql -v ON_ERROR_STOP=1 \
    -U "${PG_USER:-trantor}" -d "${PG_DATABASE:-trantor}" -c "$sql"
fi
