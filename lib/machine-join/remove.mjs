import { accountName, hostPublicKey } from "./validate.mjs";
import { shellQuote as quote } from "../../bin/crew/core.mjs";

export function removalCommand(record) {
  const account = accountName(record.account), key = hostPublicKey(record.publicKey);
  const removeKey = `set -eu
cd "$HOME/.ssh"
[ ! -L authorized_keys ] && [ -f authorized_keys ] || exit 0
tmp=$(mktemp .trantor-remove.XXXXXXXX)
trap 'rm -f "$tmp"' EXIT
awk -v key=${quote(key)} '$0 == key && !removed { removed=1; next } { print }' authorized_keys > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" authorized_keys`;
  const ownership = record.created ? `[ ! -L "$state" ] && [ -f "$state/$account" ] && [ ! -L "$state/$account" ] && [ "$(cat "$state/$account")" = "$current" ] || { echo 'Account record does not match; nothing removed.' >&2; exit 1; }` : "";
  const script = `set -eu
account=${quote(account)}
system=$(uname -s)
case "$system" in
  Darwin) state=/var/db/trantor-machine-join; current=$(dscl . -read "/Users/$account" GeneratedUID);;
  Linux) state=/var/lib/trantor-machine-join; current=$(getent passwd "$account");;
  *) exit 1;;
esac
${ownership}
if [ -f "$state/boot-$account" ] && [ ! -L "$state/boot-$account" ]; then
  if [ "$system" = Darwin ]; then
    launchctl bootout "system/com.trantor.machine.$account" >/dev/null 2>&1 || true
    rm -f "/Library/LaunchDaemons/com.trantor.machine.$account.plist"
  else
    uid=$(id -u "$account")
    sudo -H -u "$account" env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user disable --now trantor-machine.service >/dev/null 2>&1 || true
    sudo -H -u "$account" /bin/sh -c 'rm -f "$HOME/.config/systemd/user/trantor-machine.service"; XDG_RUNTIME_DIR="/run/user/$(id -u)" systemctl --user daemon-reload' || true
    if [ "$(cat "$state/boot-$account")" = new-linger ]; then loginctl disable-linger "$account"; fi
  fi
  sudo -H -u "$account" /bin/sh -c 'rm -f "$HOME/.local/share/trantor-machine/supervisor.sh" "$HOME/.local/share/trantor-machine/supervisor.mjs" "$HOME/.local/share/trantor-machine/projects.json" "$HOME/.agent-bus/machine-supervisor.json" "$HOME/.agent-bus/machine-supervisor.pid"'
  rm -f "$state/boot-$account"
fi
${record.created ? `if [ "$system" = Darwin ]; then sysadminctl -deleteUser "$account"; else userdel --remove "$account"; fi
rm -f "$state/$account"` : `sudo -H -u "$account" /bin/sh -c ${quote(removeKey)}`}
`;
  return `sudo sh -c ${quote(script)}`;
}
