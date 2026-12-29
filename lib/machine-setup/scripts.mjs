import { serviceSpec } from "../service-catalog.mjs";
import { copyProbe } from "./registry.mjs";
import { readFileSync } from "node:fs";
import { shellQuote as quote } from "../../bin/crew/core.mjs";

export const NODE_VERSION = "22.24.0";
export const PREFIX = `set -eu
umask 077
[ "$(id -u)" != 0 ] || { echo 'Use the ordinary invited account, not root.' >&2; exit 1; }
export PATH="$HOME/.local/bin:$HOME/.local/share/trantor-machine/node/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export npm_config_prefix="$HOME/.local"
export npm_config_cache="$HOME/.cache/trantor-npm"
mkdir -p "$HOME/.local/share/trantor-machine" "$HOME/.local/bin" "$HOME/.agent-bus"
cd "$HOME/.local/share/trantor-machine"
`;
export const nodeScript = `${PREFIX}
lock=node-install.lock
attempts=0
until mkdir "$lock" 2>/dev/null; do
  attempts=$((attempts + 1))
  owner=$(cat "$lock/pid" 2>/dev/null || true)
  case "$owner" in ''|*[!0-9]*) if [ "$attempts" -gt 5 ]; then rmdir "$lock" 2>/dev/null || true; fi;;
    *) if ! kill -0 "$owner" 2>/dev/null; then rm -rf "$lock"; fi;; esac
  [ "$attempts" -lt 300 ] || { echo 'Another Node installation is still running. Retry after it finishes.' >&2; exit 1; }
  sleep 1
done
printf '%s\\n' "$$" > "$lock/pid"
work=
trap 'rm -rf "$lock"; [ -z "$work" ] || rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
if [ "$(./node/bin/node --version 2>/dev/null || true)" = v${NODE_VERSION} ]; then echo unchanged; exit 0; fi
case "$(uname -s)" in Darwin) os=darwin;; Linux) os=linux;; *) echo 'Only macOS and Linux are supported.' >&2; exit 1;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64;; x86_64) arch=x64;; *) echo 'Only arm64 and x64 are supported.' >&2; exit 1;; esac
archive="node-v${NODE_VERSION}-$os-$arch.tar.gz"
work=$(mktemp -d ./node-download.XXXXXXXX)
trap 'rm -rf "$work" "$lock"' EXIT
curl -q -fSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 180 "https://nodejs.org/dist/v${NODE_VERSION}/$archive" -o "$work/$archive"
curl -q -fSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 30 'https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt' -o "$work/checksums"
expected=$(awk -v file="$archive" '$2 == file {print $1}' "$work/checksums")
[ "\${#expected}" = 64 ] || { echo 'The official archive checksum is missing.' >&2; exit 1; }
if command -v shasum >/dev/null 2>&1; then actual=$(shasum -a 256 "$work/$archive"); else actual=$(sha256sum "$work/$archive"); fi
[ "\${actual%% *}" = "$expected" ] || { echo 'The Node archive checksum does not match.' >&2; exit 1; }
tar -xzf "$work/$archive" -C "$work"
[ "$("$work/node-v${NODE_VERSION}-$os-$arch/bin/node" --version)" = v${NODE_VERSION} ]
rm -rf node.previous
if [ -e node ]; then mv node node.previous; fi
mv "$work/node-v${NODE_VERSION}-$os-$arch" node
rm -rf node.previous
echo changed
`;
export const pathScript = `${PREFIX}
node <<'JS'
const fs = require('node:fs'), path = require('node:path');
const oldLine = 'export PATH="$HOME/.local/share/trantor-machine/node/bin:$HOME/.local/bin:$PATH"';
const line = 'export PATH="$HOME/.local/bin:$HOME/.local/share/trantor-machine/node/bin:$PATH"; export npm_config_prefix="$HOME/.local"';
let changed = false;
for (const name of ['.profile', '.bash_profile', '.bashrc', '.zprofile', '.zshenv']) {
  const file = path.join(process.env.HOME, name);
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = text.split('\\n');
  const after = line + '\\n' + lines.filter(row => row !== oldLine && row !== line).join('\\n');
  if (text !== after) { fs.writeFileSync(file, after, { mode: 0o600 }); changed = true; }
}
console.log(changed ? 'changed' : 'unchanged');
JS
`;
// Remove only the duplicate package in our Node distribution; never follow a relocated prefix.
export const removeShadowScript = `${PREFIX}
for directory in "$HOME/.local/share/trantor-machine/node" "$HOME/.local/share/trantor-machine/node/lib" "$HOME/.local/share/trantor-machine/node/lib/node_modules" "$HOME/.local/share/trantor-machine/node/bin"; do
  [ ! -L "$directory" ] || { echo "Cannot clean the managed Node prefix: $directory is a symlink." >&2; exit 1; }
done
if [ -e node/lib/node_modules/trantor ] || [ -L node/lib/node_modules/trantor ]; then
  npm uninstall --global --prefix "$HOME/.local/share/trantor-machine/node" --ignore-scripts --no-audit --no-fund trantor >&2
  echo changed
else
  echo unchanged
fi
`;
export function verifyLoginScript(version) {
  const probe = `resolved=$(command -v trantor || true)
status=0
actual=$(trantor --version 2>/dev/null) || status=$?
if [ "$status" != 0 ] || [ "$actual" != ${quote(version)} ]; then
  echo "Trantor login shell resolves \${resolved:-no copy} (version \${actual:-missing}); expected ${version}." >&2
  exit 1
fi
status=0
prefix=$(npm prefix -g 2>/dev/null) || status=$?
if [ "$status" != 0 ] || [ "$prefix" != "$HOME/.local" ]; then
  resolved=$(command -v npm || true)
  echo "Login npm prefix from \${resolved:-no copy} is \${prefix:-missing}; expected $HOME/.local." >&2
  exit 1
fi
for binary in claude codex kimi; do
  resolved=$(command -v "$binary" || true)
  echo "$binary login shell resolves \${resolved:-no copy}." >&2
  if [ -e "$HOME/.local/share/trantor-machine/node/bin/$binary" ]; then
    echo "$binary also has a copy in $HOME/.local/share/trantor-machine/node/bin; kept it, with $HOME/.local/bin first in the managed PATH." >&2
  fi
done`;
  return `/usr/bin/env -i HOME="$HOME" USER="\${USER:-$(id -un)}" LOGNAME="\${LOGNAME:-$(id -un)}" SHELL="\${SHELL:-/bin/sh}" TERM="\${TERM:-dumb}" PATH="$(/usr/bin/getconf PATH)" "\${SHELL:-/bin/sh}" -lc ${quote(probe)}\n`;
}
export function npmScript(binary, spec) {
  return `${PREFIX}
if "$HOME/.local/bin/${binary}" --version >/dev/null 2>&1; then echo unchanged; exit 0; fi
npm install --global --no-audit --no-fund ${quote(spec)} >&2
"$HOME/.local/bin/${binary}" --version >&2
echo changed\n`;
}
export const herdrScript = `${PREFIX}
if "$HOME/.local/bin/herdr" --version >/dev/null 2>&1; then echo unchanged; exit 0; fi
work=$(mktemp -d ./herdr-download.XXXXXXXX)
trap 'rm -rf "$work"' EXIT HUP INT TERM
curl -q -fSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 60 https://herdr.dev/install.sh -o "$work/install.sh"
HERDR_INSTALL_DIR="$HOME/.local/bin" sh "$work/install.sh" >&2
"$HOME/.local/bin/herdr" --version >&2
echo changed
`;
export function configScript(projects) {
  return `${PREFIX}
node <<'JS'
const fs = require('node:fs'), path = require('node:path');
const file = path.join(process.env.HOME, '.agent-bus/config.json');
const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const config = before ? JSON.parse(before) : {};
${copyProbe}
config.enrollBy = 'caller';
config.hubs ||= {};
config.projectFolders ||= {};
for (const row of ${JSON.stringify(projects.map(({ project, hub }) => ({ project, hub })))}) {
  const saved = config.projectFolders[row.project];
  const folder = saved && fs.existsSync(saved) ? saved : path.join(process.env.HOME, 'development', row.project);
  if (lacksCopy(folder)) { delete config.hubs[row.project]; delete config.projectFolders[row.project]; continue; }
  config.hubs[row.project] = row.hub;
  // A folder this machine chose stays, unless it's gone: the copy lands in the usual place then.
  if (!config.projectFolders[row.project] || !fs.existsSync(config.projectFolders[row.project])) config.projectFolders[row.project] = path.join(process.env.HOME, 'development', row.project);
}
const after = JSON.stringify(config, null, 2) + '\\n';
if (before !== after) { fs.writeFileSync(file + '.setup', after, { mode: 0o600 }); fs.renameSync(file + '.setup', file); }
console.log(before === after ? 'unchanged' : 'changed');
JS
`;
}
export function supervisorScript(projects) {
  const source = readFileSync(new URL("./supervisor.mjs", import.meta.url), "utf8");
  return `${PREFIX}
node <<'JS'
const fs = require('node:fs'), path = require('node:path');
const dir = path.join(process.env.HOME, '.local/share/trantor-machine');
let changed = false;
const projectsFile = path.join(dir, 'projects.json');
const previous = fs.existsSync(projectsFile) ? JSON.parse(fs.readFileSync(projectsFile, 'utf8')) : [];
${copyProbe}
const configFile = path.join(process.env.HOME, '.agent-bus/config.json');
const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
const projects = [...new Set([...previous, ...${JSON.stringify(projects)}])].filter(project => {
  const folder = config.projectFolders?.[project] || path.join(process.env.HOME, 'development', project);
  return !lacksCopy(folder) || (previous.includes(project) && config.projectFolders?.[project] && !fs.existsSync(folder));
});
const files = {
  'supervisor.mjs': ${JSON.stringify(source)},
  'projects.json': JSON.stringify(projects, null, 2) + '\\n',
  'supervisor.sh': '#!/bin/sh\\nexport PATH="$HOME/.local/bin:$HOME/.local/share/trantor-machine/node/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"\\nexport npm_config_prefix="$HOME/.local"\\nexport AGENT_BUS_DIR="$HOME/.agent-bus"\\ncd "$HOME"\\nexec node "$HOME/.local/share/trantor-machine/supervisor.mjs"\\n'
};
for (const [name, content] of Object.entries(files)) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) {
    fs.writeFileSync(file + '.setup', content, { mode: 0o700 }); fs.renameSync(file + '.setup', file); changed = true;
  }
}
if (process.platform === 'linux') {
  const unitDir = path.join(process.env.HOME, '.config/systemd/user');
  fs.mkdirSync(unitDir, { recursive: true });
  const file = path.join(unitDir, '${serviceSpec("machine").units[0]}');
  const content = '[Unit]\\nDescription=Trantor machine services\\nAfter=network.target\\n[Service]\\nExecStart=/bin/sh %h/.local/share/trantor-machine/supervisor.sh\\nRestart=always\\nRestartSec=30\\n[Install]\\nWantedBy=default.target\\n';
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) { fs.writeFileSync(file, content, { mode: 0o600 }); changed = true; }
}
console.log(changed ? 'changed' : 'unchanged');
JS
if [ "$(uname -s)" = Linux ]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
  if ! systemctl --user is-enabled --quiet ${serviceSpec("machine").units[0]} || ! systemctl --user is-active --quiet ${serviceSpec("machine").units[0]}; then
    systemctl --user daemon-reload
    systemctl --user enable --now ${serviceSpec("machine").units[0]}
    printf 'changed\\n'
  fi
fi
`;
}
