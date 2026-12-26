  account_home=$(sudo -H -u "$account" /bin/sh -c 'printf "%s\n" "$HOME"')
  case "$account_home" in /*) ;; *) fail 'The account needs an absolute home folder.' ;; esac
  case "$system" in
    Darwin)
      label="com.trantor.machine.$account"
      plist="/Library/LaunchDaemons/$label.plist"
      if [ -e "$plist" ] || [ -L "$plist" ]; then
        [ ! -L "$plist" ] && [ -f "$plist" ] && [ "$(owner_mode "$plist")" = 0:644 ] && [ -f "$state/boot-$account" ] || fail 'An unmanaged boot service already uses this name. Ask an administrator to review it.'
      fi
      home_xml=$(printf '%s' "$account_home" | sed 's/\&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g')
      cat > "$work/boot.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>UserName</key><string>$account</string>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>$home_xml</string></dict>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>while [ ! -f "\$HOME/.local/share/trantor-machine/supervisor.sh" ]; do sleep 10; done; exec /bin/sh "\$HOME/.local/share/trantor-machine/supervisor.sh"</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
</dict></plist>
PLIST
      if ! cmp -s "$work/boot.plist" "$plist"; then
        install -o root -g wheel -m 644 "$work/boot.plist" "$plist"
      fi
      printf '%s\n' "$label" > "$state/boot-$account"
      if ! launchctl print "system/$label" >/dev/null 2>&1; then launchctl bootstrap system "$plist"; fi
      ;;
    Linux)
      if [ ! -f "$state/boot-$account" ]; then
        if [ "$(loginctl show-user "$account" -p Linger --value 2>/dev/null || true)" = yes ]; then
          printf 'existing-linger\n' > "$state/boot-$account"
        else
          printf 'new-linger\n' > "$state/boot-$account"
        fi
      fi
      loginctl enable-linger "$account"
      ;;
  esac
