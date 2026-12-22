// #17754: the private place snapshots go. Never origin, never a public host.
import { lookup } from "node:dns/promises";
import { mkdirSync, realpathSync } from "node:fs";
import { isIP, isIPv4 } from "node:net";
import { basename, dirname, join, posix, resolve } from "node:path";
import { publicIpv4 } from "../../bin/leak-guard.mjs";
import { CarryStop, git, gitText, runBounded } from "./git.mjs";

const HOST = "[A-Za-z0-9][A-Za-z0-9._-]*";
const PATH = "/[A-Za-z0-9._/@+-]+";
const SSH_URL = new RegExp(`^ssh://(?:([A-Za-z0-9_][A-Za-z0-9._-]*)@)?(${HOST})(?::(\\d{1,5}))?(${PATH})$`);
const SCP = new RegExp(`^(?:([A-Za-z0-9_][A-Za-z0-9._-]*)@)?(${HOST}):(${PATH})$`);
const FORGE = /(?:^|\.)(?:github|gitlab|bitbucket|codeberg|gitea|gitee|sourceforge|launchpad|azure|visualstudio|sr|huggingface|amazonaws|googlesource|pagure|notabug|framagit)\.(?:com|org|net|ht|co|io)$/i;
const PRIVATE_NAME = /(?:^[^.]+|\.(?:local|lan|home|internal|intranet|localhost|test|home\.arpa|ts\.net))$/i;

/** Turns the carryRemote setting into { url, host, user, port, path }; host is "" for a local folder. */
export function parseRemote(setting, project) {
  const filled = String(setting ?? "").trim().replaceAll("<project>", () => project);
  const ssh = SSH_URL.exec(filled) ?? (filled.includes("://") ? null : ((m) => m && [m[0], m[1], m[2], undefined, m[3]])(SCP.exec(filled)));
  const [user = "", host = "", port = "", path = ""] = ssh ? ssh.slice(1) : ["", "", "", new RegExp(`^${PATH}$`).test(filled) ? filled : ""];
  if (!path || path.split("/").some(part => part === ".." || part === ".") || !path.endsWith(".git") || basename(path) === ".git") {
    throw new CarryStop("error", "carryRemote must look like host:/path/<project>.git, ssh://host/path/<project>.git or /path/<project>.git");
  }
  const url = host ? `ssh://${user ? `${user}@` : ""}${host}${port ? `:${port}` : ""}${path}` : path;
  return { url, host, user, port, path };
}

export function privateAddress(address) {
  const mapped = address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  if (isIPv4(mapped)) {
    const octets = mapped.split(".");
    const tailnet = octets[0] === "100" && Number(octets[1]) >= 64 && Number(octets[1]) <= 127;
    return tailnet || !publicIpv4(octets);
  }
  return mapped === "::1" || /^f[cd]/.test(mapped) || /^fe[89ab]/.test(mapped);
}

const sshArgs = remote => ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...(remote.port ? ["-p", remote.port] : []),
  "--", remote.user ? `${remote.user}@${remote.host}` : remote.host];

/** An ssh alias can point anywhere, so the real host name is what gets judged. */
export async function requirePrivateHost(ctx, remote, resolveName = lookup) {
  if (!remote.host) return "";
  const config = runBounded(ctx, "ssh", ["-G", ...sshArgs(remote)]);
  const real = /^hostname (\S+)$/m.exec(String(config.stdout))?.[1] ?? "";
  if (config.status !== 0 || !real) throw new CarryStop("error", `ssh does not know the carry host ${remote.host}`);
  const refuse = () => { throw new CarryStop("error", `the carry host ${remote.host} is public; use a machine on your own network or tailnet`); };
  if (FORGE.test(remote.host) || FORGE.test(real)) refuse();
  if (isIP(real)) { if (!privateAddress(real)) refuse(); return real; }
  if (PRIVATE_NAME.test(real)) return real;
  let addresses = [];
  try { addresses = await resolveName(real, { all: true }); }
  catch { throw new CarryStop("skip", `could not look up the carry host ${remote.host}`); }
  if (!addresses.length || addresses.some(row => !privateAddress(row.address))) refuse();
  return real;
}

const plainPath = path => posix.normalize("/" + path).replace(/\/+$/, "").replace(/\.git$/, "");
const canonical = name => name.toLowerCase().replace(/\.$/, "");

async function sameDestination(ctx, url, hosts, path, resolveName) {
  const ssh = /^(?:ssh|git\+ssh|ssh\+git|git|https?):\/\/(?:([^@/]*)@)?([\w.-]+)(?::(\d+))?(\/.*)$/i.exec(url);
  const scp = !ssh && /^(?:([\w.-]+)@)?([\w.-]+):(.+)$/.exec(url);
  if (!ssh && !scp) return false;
  const [, user, host, port, raw] = ssh || [null, scp[1], scp[2], "", scp[3]];
  let folder;
  try { folder = decodeURIComponent(raw); }
  catch { throw new CarryStop("error", "could not compare a project remote with carryRemote"); }
  const home = !folder.startsWith("/") || /^\/~[^/]*\//.test(folder);
  const relative = plainPath(folder.replace(/^\/?~[^/]*\//, ""));
  const destination = plainPath(path);
  if (destination !== relative && !(home && destination.endsWith(relative))) return false;
  if (hosts.has(canonical(host))) return true;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(host)) return true;
  const config = runBounded(ctx, "ssh", ["-G", ...sshArgs({ host, user: /^[a-z0-9_.-]+$/i.test(user ?? "") ? user : "", port })]);
  const real = /^hostname (\S+)$/m.exec(String(config.stdout))?.[1];
  if (!real || config.status !== 0 || hosts.has(canonical(real))) return true;
  const addresses = async name => isIP(name) ? [name] : (await resolveName(name, { all: true })).map(row => row.address);
  try {
    const theirs = new Set(await addresses(real));
    for (const host of hosts) {
      if ((await addresses(host)).some(address => theirs.has(address))) return true;
    }
    return false;
  } catch { throw new CarryStop("error", "could not resolve both destinations to prove the carry remote is separate"); }
}
const real = path => { try { return realpathSync(path); } catch { return resolve(path); } };

/** Refuses a carry remote that is one of the project's own remotes, whatever name or rewrite it has. */
export async function requireNotProjectRemote(ctx, repo, remote, realHost, resolveName = lookup) {
  const names = (gitText(ctx, repo.root, ["remote"]) || "").split("\n").filter(Boolean);
  const urls = names.flatMap(name => [[], ["--push"]].flatMap(side =>
    (gitText(ctx, repo.root, ["remote", "get-url", "--all", ...side, "--", name], { soft: true }) || "").split("\n").filter(Boolean)));
  const hosts = new Set([remote.host, realHost].map(canonical));
  const same = (await Promise.all(urls.map(async url => {
    if (!remote.host) return real(resolve(repo.root, url.replace(/^file:\/\//, ""))) === real(remote.path);
    return sameDestination(ctx, url, hosts, remote.path, resolveName);
  }))).some(Boolean);
  if (same || (!remote.host && real(remote.path) === real(repo.common))) {
    throw new CarryStop("error", "carryRemote is one of this project's own remotes; snapshots need a separate private repository");
  }
}

/** Creates the bare repository when it is missing. Safe to run again on one that exists. */
export function createRemote(ctx, remote, format) {
  if (!remote.host) {
    mkdirSync(dirname(remote.path), { recursive: true, mode: 0o700 });
    git(ctx, "/", ["init", "--bare", "--quiet", "--template=", `--object-format=${format}`, remote.path], { isolated: true });
    git(ctx, remote.path, ["config", "receive.shallowUpdate", "true"], { isolated: true });
    return;
  }
  // parseRemote only lets plain characters into the path, so the quotes here cannot be closed early.
  const path = `'${remote.path}'`;
  const command = `umask 077 && git init --bare --quiet --object-format=${format} ${path} && git --git-dir=${path} config receive.shallowUpdate true`;
  const result = runBounded(ctx, "ssh", [...sshArgs(remote), command]);
  if (result.status !== 0) {
    throw new CarryStop("error", `could not set up the carry repository on ${remote.host}: ${String(result.stderr).trim().split("\n").at(-1) || "ssh failed"}`);
  }
}

/** Every ref carry keeps there: Map ref -> sha. Null when the remote did not answer. */
export function listRemote(ctx, remote, pattern) {
  const out = gitText(ctx, "/", ["ls-remote", "--refs", "--", remote.url, pattern], { isolated: true, soft: true });
  return out === null ? null : new Map(out.split("\n").filter(Boolean).map(line => { const [sha, ref] = line.split("\t"); return [ref, sha]; }));
}

export const machineRef = machine => join("refs/trantor/carry", machine);
