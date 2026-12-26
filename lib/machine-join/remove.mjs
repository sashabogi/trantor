import { accountName, hostPublicKey } from "./validate.mjs";
import { shellQuote } from "../../bin/crew/core.mjs";

export function removalCommand(record) {
  const account = accountName(record.account), key = hostPublicKey(record.publicKey);
  if (record.created) {
    const script = `set -eu; account=${shellQuote(account)}; case "$(uname -s)" in Darwin) state=/var/db/trantor-machine-join; current=$(dscl . -read "/Users/$account" GeneratedUID);; Linux) state=/var/lib/trantor-machine-join; current=$(getent passwd "$account");; *) exit 1;; esac; [ ! -L "$state" ] && [ -f "$state/$account" ] && [ ! -L "$state/$account" ] && [ "$(cat "$state/$account")" = "$current" ] || { echo 'Account record does not match; nothing removed.' >&2; exit 1; }; if [ "$(uname -s)" = Darwin ]; then sysadminctl -deleteUser "$account"; else userdel --remove "$account"; fi; rm -f "$state/$account"`;
    return `sudo sh -c ${shellQuote(script)}`;
  }
  const script = `set -eu; cd "$HOME/.ssh"; [ ! -L authorized_keys ] && [ -f authorized_keys ]; tmp=$(mktemp .trantor-remove.XXXXXXXX); trap 'rm -f "$tmp"' EXIT; awk -v key=${shellQuote(key)} '$0 != key { print }' authorized_keys > "$tmp"; chmod 600 "$tmp"; mv -f "$tmp" authorized_keys`;
  return `sudo -H -u ${shellQuote(account)} sh -c ${shellQuote(script)}`;
}
