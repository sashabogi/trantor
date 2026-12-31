// #19194: the rented machine's side: the script it runs as its first process, and how we reach it.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEASE_MS } from "./money.mjs";

const JOB = "trantor-job", ALIVE = ".trantor-alive", ENV = ".trantor-env";
/** From the first second of the machine to the first contact, its image's download not counted. */
const BOOT_MS = 8 * 60_000;
export const quote = text => `'${String(text).replaceAll("'", `'\\''`)}'`;

/** Ends the first process, and with it the machine, when the time is up or nobody has been in touch. Needs no key and no network, unless
 *  the service keeps ended machines: then `goodbye` deletes it there. */
export function watchScript({ maxMs, leaseMs = LEASE_MS, bootMs = BOOT_MS, stepSeconds = 5, goodbye }) {
  return `alive="$HOME/${ALIVE}"; rm -f "$alive"; heard=0; mark=none
while [ $SECONDS -lt ${Math.ceil(maxMs / 1000)} ]; do
  now=$(stat -c %y "$alive" 2>/dev/null || echo none)
  if [ "$now" != "$mark" ]; then mark=$now; heard=$SECONDS; fi
  if [ "$mark" = none ]; then limit=${Math.ceil(bootMs / 1000)}; else limit=${Math.ceil(leaseMs / 1000)}; fi
  [ $((SECONDS - heard)) -ge $limit ] && break
  sleep ${stepSeconds}
done
${goodbye ? `${goodbye.last}\n` : ""}exit 0`;
}

/** The watch starts first, so a machine whose ssh never comes up still ends. The service's own key for the machine is not handed to the job. */
export function firstProcess(options) {
  return `unset RUNPOD_API_KEY
${options.goodbye ? `${options.goodbye.first}\n` : ""}export HOME=/root
( umask 077; mkdir -p /root/.ssh /run/sshd; printf '%s\\n' "$PUBLIC_KEY" > /root/.ssh/authorized_keys; unset PUBLIC_KEY; export -p > /root/${ENV}
  if ! command -v sshd >/dev/null 2>&1 && [ ! -x /usr/sbin/sshd ]; then apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server; fi
  ssh-keygen -A; /usr/sbin/sshd -o PasswordAuthentication=no ) &
${watchScript(options)}`;
}

/** A key pair for one rental, gone with it. */
export function rentalKey() {
  const dir = mkdtempSync(join(tmpdir(), "trantor-rent-"));
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "trantor-rent", "-f", join(dir, "key")]);
  return { dir, publicKey: readFileSync(join(dir, "key.pub"), "utf8").trim(), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

const finished = child => new Promise((done, broke) => {
  child.once("error", broke);
  child.once("close", (code, signal) => done(code ?? (signal ? 1 : 0)));
});

export function reach({ ssh: { host, port }, dir }) {
  const flags = ["-F", "/dev/null", "-i", join(dir, "key"), "-p", String(port), "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${join(dir, "known")}`, "-o", "LogLevel=ERROR",
    "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=6", `root@${host}`];
  const ssh = (command, stdio, signal) => spawn("ssh", [...flags, command], { stdio, signal, killSignal: "SIGTERM" });

  async function piped(from, to) {
    from.stdout.on("error", () => {});
    to.stdin.on("error", () => {});
    from.stdout.pipe(to.stdin);
    const [sent, taken] = await Promise.all([finished(from), finished(to)]);
    return sent === 0 && taken === 0;
  }

  return {
    /** Says that the owner is there. Also the first contact. */
    alive: async signal => await finished(ssh(`touch ~/${ALIVE}`, "ignore", signal)).catch(() => 1) === 0,

    async send({ root, paths, signal }) {
      const pack = spawn("tar", ["-C", root, "--exclude=.git", "--exclude=.env", "--exclude=.env.*", "--null", "-T", "-", "-czf", "-"],
        { stdio: ["pipe", "pipe", "inherit"], signal, env: { ...process.env, COPYFILE_DISABLE: "1" } });
      pack.stdin.on("error", () => {});
      pack.stdin.end(paths.map(path => `./${path}\0`).join(""));
      const there = ssh(`mkdir -p ~/${JOB} && tar -xzf - --no-same-owner -C ~/${JOB}`, ["pipe", "ignore", "inherit"], signal);
      if (!await piped(pack, there)) throw new Error("the files did not arrive on the rented machine");
    },

    run({ command, out, signal }) {
      const line = command.map(quote).join(" ");
      return finished(ssh(`{ [ ! -f ~/${ENV} ] || . ~/${ENV}; } && cd ~/${JOB} && exec ${line}`, ["ignore", out, "inherit"], signal));
    },

    /** true when the path came back. Only the asked path is unpacked, whatever the machine sends. */
    async fetch({ root, path, signal }) {
      const member = `./${path}`;
      const there = ssh(`cd ~/${JOB} && [ -e ${quote(member)} ] && tar -czf - -- ${quote(member)}`, ["ignore", "pipe", "inherit"], signal);
      const unpack = spawn("tar", ["-xzf", "-", "-C", root, "--", member], { stdio: ["pipe", "ignore", "ignore"], signal });
      return piped(there, unpack);
    },
  };
}
