#!/bin/sh
trantor_join() {
  set -eu
  PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin
  export PATH
  account=@@ACCOUNT@@
  existing=@@EXISTING@@
  invited_address=@@ADDRESS@@
  public_key=@@PUBLIC_KEY@@
  origin=@@ORIGIN@@
  reply_secret=@@REPLY_SECRET@@
  printf 'Trantor will enable SSH, prepare the ordinary account %s, add one public key and a boot service, and return SSH host public keys.\n' "$account"
  fail() { printf '%s\n' "$1" >&2; exit 1; }
  [ "$(id -u)" = 0 ] || fail 'Run the invitation with sudo.'
  system=$(uname -s)
  case "$system" in Darwin|Linux) ;; *) fail 'This invitation supports macOS and Linux with systemd.' ;; esac
  case "$system" in
    Darwin)
      interfaces=$(ifconfig) || fail 'Could not read network interfaces. Check that Tailscale is connected, then retry.'
      actual_addresses=$(printf '%s\n' "$interfaces" | awk '$1 == "inet" || $1 == "inet6" { sub(/%.*/, "", $2); print $2 }')
      ;;
    Linux)
      interfaces=$(ip -o addr) || fail 'Could not read network interfaces. Install iproute2 and check that Tailscale is connected, then retry.'
      actual_addresses=$(printf '%s\n' "$interfaces" | awk '$3 == "inet" || $3 == "inet6" { sub(/\/.*/, "", $4); print $4 }')
      ;;
  esac
  printf '%s\n' "$actual_addresses" | grep -Fqx "$invited_address" || fail 'This is not the invited computer. Nothing was changed.'

  ordinary() {
    [ "$(id -u "$account")" -ne 0 ] || fail 'This account is an administrator. Choose a standard account.'
    groups=$(id -Gn "$account") || fail 'Could not check account groups.'
    case " $groups " in *' admin '*|*' sudo '*|*' wheel '*|*' root '*)
      fail 'This account is an administrator. Make it a standard account in Users & Groups (macOS) or remove its sudo rights (Linux), then retry.' ;; esac
    sudo_permissions=$(LC_ALL=C sudo -n -l -U "$account" 2>&1) || true
    if ! printf '%s\n' "$sudo_permissions" | grep -Fq 'is not allowed to run sudo'; then
      fail 'Could not confirm that this account has no sudo permissions. Ask an administrator to check its sudo permissions or choose a standard account, then retry.'
    fi
  }
  present=no
  if id -u "$account" >/dev/null 2>&1; then present=yes; ordinary; fi
  if [ "$existing" = yes ] && [ "$present" = no ]; then fail 'The --account user does not exist. Create a standard account first.'; fi
  case "$system" in
    Darwin) state=/var/db/trantor-machine-join ;;
    Linux)
      state=/var/lib/trantor-machine-join
      command -v systemctl >/dev/null 2>&1 || fail 'This Linux computer needs systemd.'
      command -v sshd >/dev/null 2>&1 || fail 'Install the OpenSSH server first.'
      ;;
  esac
  owner_mode() {
    if [ "$system" = Darwin ]; then stat -f '%u:%Lp' "$1"; else stat -c '%u:%a' "$1"; fi
  }
  if [ -e "$state" ] || [ -L "$state" ]; then
    [ ! -L "$state" ] && [ -d "$state" ] && [ "$(owner_mode "$state")" = 0:700 ] || fail 'Unsafe Trantor account record directory. Nothing was changed.'
  fi
  marker="$state/$account"
  owned=no
  identity() {
    if [ "$system" = Darwin ]; then dscl . -read "/Users/$account" GeneratedUID; else getent passwd "$account"; fi
  }
  if [ "$present" = yes ] && [ -f "$marker" ] && [ ! -L "$marker" ] && [ "$(owner_mode "$marker")" = 0:600 ]; then
    if [ "$(cat "$marker")" = "$(identity)" ]; then owned=yes; fi
  fi
  if [ "$present" = yes ] && [ "$existing" = no ] && [ "$owned" = no ]; then
    fail 'The agents account already exists and Trantor did not make it. Invite again with --account agents to use that standard account.'
  fi
  if [ "$present" = yes ]; then
    account_home=$(sudo -H -u "$account" /bin/sh -c 'printf "%s\n" "$HOME"') || fail 'Could not read the account home folder.'
    case "$account_home" in /*) ;; *) fail 'Ask an administrator to set an absolute home folder for this account, then retry.' ;; esac
    if [ ! -d "$account_home" ]; then
      [ ! -e "$account_home" ] && [ ! -L "$account_home" ] || fail "The home folder for $account is not a directory. Ask an administrator to repair it, then retry."
      case "$system" in
        Darwin)
          printf 'Creating the home folder for %s.\n' "$account"
          createhomedir -c -u "$account" >/dev/null || fail "Could not create the home folder for $account. Ask an administrator to check its home folder setting, then retry."
          [ -d "$account_home" ] || fail "The home folder for $account is still missing. Ask an administrator to check its home folder setting, then retry."
          ;;
        Linux) fail "The $account account has no home folder. Ask an administrator to create its configured home folder, owned by $account, then retry." ;;
      esac
    fi
  fi
  umask 077
  mkdir -p "$state"
  [ "$(owner_mode "$state")" = 0:700 ] || fail 'The Trantor account record directory is not private.'
  mkdir "$state/lock" 2>/dev/null || fail 'Another account setup is running. If it was interrupted, an administrator must remove the Trantor account record lock directory.'
  work=$(mktemp -d "$state/try.XXXXXXXX")
  new_account_identity=
  new_account_pending=no
  new_account_home=no
  cleanup() {
    exit_status=$?
    trap - EXIT HUP INT TERM
    if [ "$new_account_pending" = yes ]; then
      current_identity=$(identity 2>/dev/null) || current_identity=
      if [ -n "$new_account_identity" ] && [ "$current_identity" = "$new_account_identity" ]; then
        if [ "$system" = Linux ]; then
          userdel --remove "$account" >/dev/null 2>&1 || true
        elif [ "$new_account_home" = yes ]; then
          sysadminctl -deleteUser "$account" >/dev/null 2>&1 || true
        else
          dscl . -delete "/Users/$account" >/dev/null 2>&1 || true
        fi
        if id -u "$account" >/dev/null 2>&1; then
          printf 'Could not remove the incomplete account %s. Ask an administrator to review it before retrying.\n' "$account" >&2
        else
          rm -f "$marker"
          printf 'Removed the incomplete account %s created by this run.\n' "$account" >&2
        fi
      else
        printf 'The incomplete account identity changed or could not be verified. Nothing was deleted; ask an administrator to review %s.\n' "$account" >&2
      fi
    fi
    rm -rf "$work"
    rmdir "$state/lock"
    exit "$exit_status"
  }
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  if [ "$present" = no ]; then
    case "$system" in
      Darwin)
        [ ! -e "/Users/$account" ] && [ ! -L "/Users/$account" ] || fail 'The account home already exists. Nothing was created.'
        uid=501
        while dscl . -search /Users UniqueID "$uid" | grep -q .; do
          uid=$((uid + 1)); [ "$uid" -lt 2000 ] || fail 'No ordinary account ID is available.'
        done
        if dscl . -read "/Users/$account" >/dev/null 2>&1; then fail 'The account appeared during setup. Nothing was created; retry with --account if it is yours.'; fi
        dscl . -create "/Users/$account"
        new_account_pending=yes
        new_account_identity=$(identity)
        [ -n "$new_account_identity" ] || fail 'Could not read the new account identity.'
        dscl . -create "/Users/$account" UniqueID "$uid"
        dscl . -create "/Users/$account" PrimaryGroupID 20
        dscl . -create "/Users/$account" UserShell /bin/bash
        dscl . -create "/Users/$account" NFSHomeDirectory "/Users/$account"
        dscl . -create "/Users/$account" RealName 'Trantor agents'
        dscl . -create "/Users/$account" Password '*'
        new_account_home=yes
        createhomedir -c -u "$account" >/dev/null
        ;;
      Linux)
        [ ! -e "/home/$account" ] && [ ! -L "/home/$account" ] || fail 'The account home already exists. Nothing was created.'
        record_tag=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
        [ "${#record_tag}" = 32 ] || fail 'Could not make an account ownership record.'
        new_account_pending=yes
        useradd --create-home --user-group --groups '' --home-dir "/home/$account" --shell /bin/bash --password '*' --comment "Trantor agents $record_tag" "$account" || {
          new_account_identity=$(getent passwd "$account" || true)
          case "$new_account_identity" in *":Trantor agents $record_tag:"*) ;; *) new_account_identity= ;; esac
          fail 'Could not finish creating the account.'
        }
        new_account_identity=$(identity)
        ;;
    esac
    ordinary
    identity > "$marker"
    owned=yes
    new_account_pending=no
  fi

  # Run every write under the account's UID: a changed symlink cannot turn it into a root write.
  sudo -H -u "$account" /bin/sh -c '
    set -eu
    umask 077
    cd "$HOME" 2>/dev/null || { echo "Cannot open the account home folder. Ask an administrator to check its path and permissions, then retry." >&2; exit 1; }
    [ ! -L .ssh ] || { echo "The .ssh directory must not be a symlink." >&2; exit 1; }
    mkdir -p .ssh
    chmod 700 .ssh
    cd .ssh
    [ ! -L authorized_keys ] && { [ ! -e authorized_keys ] || [ -f authorized_keys ]; } || exit 1
    if [ -f authorized_keys ] && grep -Fqx "$1" authorized_keys; then chmod 600 authorized_keys; exit 0; fi
    tmp=$(mktemp .trantor-keys.XXXXXXXX)
    trap '\''rm -f "$tmp"'\'' EXIT
    if [ -f authorized_keys ]; then cat authorized_keys > "$tmp"; fi
    if [ -s "$tmp" ]; then printf "\n" >> "$tmp"; fi
    printf "%s\n" "$1" >> "$tmp"
    chmod 600 "$tmp"
    mv -f "$tmp" authorized_keys
  ' sh "$public_key"

  ssh-keygen -A
  case "$system" in
    Darwin)
      if dscl . -read /Groups/com.apple.access_ssh >/dev/null 2>&1; then
        dseditgroup -o edit -a "$account" -t user com.apple.access_ssh
      fi
      if launchctl print system/com.openssh.sshd >/dev/null 2>&1; then
        printf '%s\n' 'Remote Login is already on.'
      else
        launchctl load -w /System/Library/LaunchDaemons/ssh.plist || true
      fi
      attempts=0
      until nc -z -G 2 -w 2 "$invited_address" 22 >/dev/null 2>&1; do
        attempts=$((attempts + 1))
        [ "$attempts" -lt 3 ] || fail 'SSH is not answering on port 22. Turn on Remote Login in System Settings > General > Sharing, allow this account, then download and run the invitation again.'
        sleep 1
      done
      ;;
    Linux)
      sshd -t || fail 'The existing SSH server configuration is invalid.'
      access_changed=no
      effective=$(sshd -T -C "user=$account,host=localhost,addr=$invited_address")
      if printf '%s\n' "$effective" | grep -Eiq '^allow(users|groups) '; then
        config=/etc/ssh/sshd_config
        [ ! -L "$config" ] && [ -f "$config" ] || fail 'Review the nonstandard SSH configuration before allowing this account.'
        case "$(owner_mode "$config")" in 0:600|0:644) ;; *) fail 'The SSH configuration must be owned by root and not writable by other accounts.' ;; esac
        tag="# trantor-machine-join $account"
        if ! grep -Fqx "$tag" "$config"; then
          cp -p "$config" "$work/sshd_original"
          cp -p "$config" "$work/sshd_config"
          printf '\n%s\nMatch User %s\n AllowUsers %s\n AllowGroups *\nMatch all\n' "$tag" "$account" "$account" >> "$work/sshd_config"
          sshd -t -f "$work/sshd_config" || fail 'The SSH access change did not validate. The original configuration is unchanged.'
          checked=$(sshd -T -f "$work/sshd_config" -C "user=$account,host=localhost,addr=$invited_address")
          checked=$(printf '%s\n' "$checked" | awk '{ $1 = tolower($1); print }')
          printf '%s\n' "$checked" | grep -Fqx "allowusers $account" || fail 'An earlier SSH Match rule controls this account. Ask the administrator to allow it there.'
          printf '%s\n' "$checked" | grep -Fqx 'allowgroups *' || fail 'An earlier SSH Match rule controls this account group. Ask the administrator to allow it there.'
          cmp -s "$config" "$work/sshd_original" || fail 'The SSH configuration changed during setup. Retry.'
          cp -p "$work/sshd_config" "$config"
          access_changed=yes
        fi
      fi
      if systemctl is-active --quiet ssh.service || systemctl is-active --quiet sshd.service; then
        printf '%s\n' 'SSH is already on.'
        if [ "$access_changed" = yes ]; then
          if systemctl is-active --quiet ssh.service; then systemctl reload ssh.service; else systemctl reload sshd.service; fi
        fi
      elif systemctl cat ssh.service >/dev/null 2>&1; then systemctl enable --now ssh.service
      else systemctl enable --now sshd.service; fi
      ;;
  esac
@@BOOT@@
  printf '%s\n' "$account" > "$work/receipt"
  if [ "$owned" = yes ] && [ "$existing" = no ]; then printf 'created\n'; else printf 'existing\n'; fi >> "$work/receipt"
  found=no
  for key in /etc/ssh/ssh_host_ed25519_key.pub /etc/ssh/ssh_host_ecdsa_key.pub /etc/ssh/ssh_host_rsa_key.pub; do
    if [ -f "$key" ]; then cat "$key" >> "$work/receipt"; found=yes; fi
  done
  [ "$found" = yes ] || fail 'No SSH host public keys are available.'
  # The answer secret travels through curl's stdin, never its argv or sudo's command log.
  printf 'url = "%s/joined"\nheader = "Authorization: Bearer %s"\n' "$origin" "$reply_secret" |
    curl -q --config - --noproxy '*' --proto '=http' --max-time 15 --connect-timeout 5 -fsS -H 'Content-Type: text/plain' --data-binary "@$work/receipt" >/dev/null ||
    fail 'Account setup finished but the invitation could not receive the answer. Download the invitation again while it is open.'
  printf 'Trantor can now connect as %s.\n' "$account"
}
if :; then trantor_join </dev/null; fi
