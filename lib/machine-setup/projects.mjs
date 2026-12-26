import { machineSshRoot } from "../machine-ssh-config.mjs";
import { refreshProjectSsh, rememberProjectSsh } from "../machine-join/project-ssh.mjs";
import { shellQuote as quote } from "../../bin/crew/core.mjs";
import { PREFIX } from "./scripts.mjs";
import { gitSshCommand } from "./transport.mjs";

export async function setupProject(row, { route, machine, options, remote, run, env }) {
  const { project, checkout } = row;
  const git = args => run("git", ["-C", checkout, ...args], { timeout: 120_000, env });
  const sha = await git(["rev-parse", "HEAD"]);
  const name = await git(["config", "user.name"]), email = await git(["config", "user.email"]);
  if (!name || !email) throw new Error("Set a Git author name and email in the source project first.");
  const directory = `development/${project}`;
  const prepared = await remote(`${PREFIX}
project="$HOME/"${quote(directory)}
if [ -e "$project" ] && [ ! -f "$project/.git/trantor-machine-setup" ]; then echo 'The destination exists and is not a managed project copy.' >&2; exit 1; fi
if [ ! -d "$project/.git" ]; then mkdir -p "$project"; git init -b trantor-setup "$project" >&2; printf '%s\\n' ${quote(machine.join.id)} > "$project/.git/trantor-machine-setup"; fi
[ "$(cat "$project/.git/trantor-machine-setup")" = ${quote(machine.join.id)} ] || exit 1
cd "$project"
[ -z "$(git remote)" ] || { echo 'A managed project copy must not have remotes.' >&2; exit 1; }
[ "$(git symbolic-ref --short HEAD)" = trantor-setup ] || { echo 'The managed checkout has switched branches. Keep its work and review it before setup.' >&2; exit 1; }
git config receive.denyCurrentBranch updateInstead
git config user.name ${quote(name)}
git config user.email ${quote(email)}
if [ "$(git rev-parse HEAD 2>/dev/null || true)" = ${quote(sha)} ]; then echo unchanged; else echo changed; fi
`);
  const at = route.lastIndexOf("@"), host = route.slice(at + 1), user = route.slice(0, at);
  const url = `ssh://${user}@${host.includes(":") ? `[${host}]` : host}/~/${directory}`;
  const remoteName = `trantor-${machine.join.id.slice(0, 8)}`;
  const root = machineSshRoot(env);
  const { command: ssh } = refreshProjectSsh(root, env.HOME);
  const remotes = (await git(["remote"])).split("\n");
  let changed = prepared.trim() !== "unchanged";
  let previous = "";
  try { previous = await git(["config", "--get", "core.sshCommand"]); } catch { /* No per-repository SSH command. */ }
  if (previous && previous !== ssh) throw new Error("This project has its own core.sshCommand. Keep it and configure the managed remote explicitly before retrying.");
  if (remotes.includes(remoteName)) {
    if (await git(["remote", "get-url", remoteName]) !== url) throw new Error("The managed Git remote name already points somewhere else.");
  } else {
    rememberProjectSsh(root, checkout, { remote: { id: machine.join.id, name: remoteName, url } });
    await git(["remote", "add", remoteName, url]); changed = true;
  }
  if (!previous) {
    rememberProjectSsh(root, checkout, { ssh });
    await git(["config", "--local", "core.sshCommand", ssh]); changed = true;
  }
  if (prepared.trim() !== "unchanged") await run("git", ["-C", checkout, "push", remoteName, `${sha}:refs/heads/trantor-setup`], {
    timeout: 1_800_000, env: { ...env, GIT_SSH_COMMAND: gitSshCommand(options), GIT_TERMINAL_PROMPT: "0" },
  });
  return changed ? "changed" : "unchanged";
}
