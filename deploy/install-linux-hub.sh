#!/usr/bin/env bash
# Install from a checkout already copied to TRANTOR_INSTALL_DIR.
# Requires Linux/systemd, Node/npm and openssl. An external Postgres URL is optional.
set -euo pipefail

hub_host="${TRANTOR_HUB_HOST:-localhost}"
hub_user="${TRANTOR_HUB_USER:-trantor}"
install_dir="${TRANTOR_INSTALL_DIR:-/srv/trantor}"
data_dir="${TRANTOR_DATA_DIR:-/var/lib/trantor/data}"
config_dir="${TRANTOR_CONFIG_DIR:-/etc/trantor}"
bind_address="${RELAY_HOST:-127.0.0.1}"
port="${RELAY_PORT:-4477}"
node_bin="${TRANTOR_NODE_BIN:-/usr/bin/node}"
render_dir=""
script_dir="$(dirname "$(realpath "$0")")"

while (($#)); do
  case "$1" in
    --help)
      cat <<'HELP'
Usage: install-linux-hub.sh [options]
  --host NAME         Advertised host (TRANTOR_HUB_HOST, localhost)
  --user USER         Service account (TRANTOR_HUB_USER, trantor)
  --install-dir PATH  Existing checkout (TRANTOR_INSTALL_DIR, /srv/trantor)
  --data-dir PATH     Persistent state (TRANTOR_DATA_DIR, /var/lib/trantor/data)
  --config-dir PATH   Config destination (TRANTOR_CONFIG_DIR, /etc/trantor)
  --bind ADDRESS     Listen address (RELAY_HOST, 127.0.0.1)
  --port PORT        Listen port (RELAY_PORT, 4477)
  --node PATH        Node executable (TRANTOR_NODE_BIN, /usr/bin/node)
  --render-dir PATH  Write unit/env files here only; do not install or start anything
Set DATABASE_URL to use an existing PostgreSQL database; otherwise use JSON storage.
Set RELAY_BOOTSTRAP_TOKEN to supply the initial enrollment token; otherwise one is
created. Existing hub.env is preserved on reinstall. Edit it to change settings.
Read the bootstrap token from the protected hub.env to enroll the first owner.
HELP
      exit 0 ;;
    --host|--user|--install-dir|--data-dir|--config-dir|--bind|--port|--node|--render-dir)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Missing value for $1" >&2; exit 2; }
      case "$1" in
        --host) hub_host="$2" ;; --user) hub_user="$2" ;;
        --install-dir) install_dir="$2" ;; --data-dir) data_dir="$2" ;;
        --config-dir) config_dir="$2" ;; --bind) bind_address="$2" ;;
        --port) port="$2" ;; --node) node_bin="$2" ;; --render-dir) render_dir="$2" ;;
      esac
      shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

hub_unit="$(node "$script_dir/../lib/service-catalog.mjs" hub units)"

# Restrict template values to tokens systemd can read without escaping.
[[ "$hub_user" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo 'Invalid service user' >&2; exit 2; }
[[ "$hub_host" =~ ^[a-zA-Z0-9._:-]+$ && "$bind_address" =~ ^[a-zA-Z0-9._:-]+$ ]] || { echo 'Invalid host or bind address' >&2; exit 2; }
[[ "$port" =~ ^[0-9]{1,5}$ ]] && ((10#$port > 0 && 10#$port <= 65535)) || { echo 'Invalid port' >&2; exit 2; }
for path in "$install_dir" "$data_dir" "$config_dir" "$node_bin"; do
  [[ "$path" =~ ^/[a-zA-Z0-9_./-]+$ && "$path" != / ]] || { echo 'Paths must be absolute, without spaces or special characters' >&2; exit 2; }
done
for value in "${DATABASE_URL:-}" "${RELAY_BOOTSTRAP_TOKEN:-}"; do
  [[ "$value" != *[$'\n\r\t\"\\ ']* ]] || { echo 'Environment values must not contain whitespace, quotes or backslashes' >&2; exit 2; }
done

if [[ -z "$render_dir" ]]; then
  [[ "$(uname -s)" == Linux && "$EUID" == 0 ]] || { echo 'Installation requires root on Linux; use --render-dir to preview' >&2; exit 1; }
  [[ -f "$install_dir/hub.mjs" && -x "$node_bin" ]] || { echo 'Copy the checkout to --install-dir and install Node first' >&2; exit 1; }
  if ! id "$hub_user" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir "$data_dir" --shell /usr/sbin/nologin "$hub_user"
  fi
  install -d -m 750 "$config_dir"
  install -d -m 750 -o "$hub_user" "$data_dir"
  output_dir="$config_dir"
else
  mkdir -p "$render_dir"
  output_dir="$render_dir"
fi

umask 077
if [[ ! -f "$output_dir/hub.env" ]]; then
  bootstrap_token="${RELAY_BOOTSTRAP_TOKEN:-$(openssl rand -hex 24)}"
  {
    printf 'RELAY_HOST=%s\nRELAY_PORT=%s\nRELAY_DATA_DIR=%s\n' "$bind_address" "$port" "$data_dir"
    printf 'RELAY_AUTH=enforce\nRELAY_ENROLL=invite\nRELAY_BOOTSTRAP_TOKEN=%s\n' "$bootstrap_token"
    if [[ -n "${DATABASE_URL:-}" ]]; then
      printf 'RELAY_STORE=pg\nDATABASE_URL=%s\n' "$DATABASE_URL"
    else
      printf 'RELAY_STORE=json\n'
    fi
  } > "$output_dir/hub.env"
fi
sed -e "s|@USER@|$hub_user|g" -e "s|@INSTALL_DIR@|$install_dir|g" \
    -e "s|@DATA_DIR@|$data_dir|g" -e "s|@CONFIG_DIR@|$config_dir|g" \
    -e "s|@NODE@|$node_bin|g" "$script_dir/trantor-hub.service" > "$output_dir/$hub_unit"
if [[ -n "$render_dir" ]]; then
  echo "Rendered hub.env and trantor-hub.service in $render_dir"
  exit 0
fi
npm install --prefix "$install_dir" --omit=dev --no-audit --no-fund
install -m 644 "$output_dir/$hub_unit" /etc/systemd/system/"$hub_unit"
systemctl daemon-reload
systemctl enable "$hub_unit"
systemctl restart "$hub_unit"
printf 'Hub configured for %s on port %s; settings: %s/hub.env\n' "$hub_host" "$port" "$config_dir"
