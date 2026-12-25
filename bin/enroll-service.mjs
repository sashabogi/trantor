#!/usr/bin/env node
// trantor enroll-service: sets up the service that lets seats enrol without an owner key in their account.
import { execFileSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { install, status, uninstall, USAGE } from "../lib/enroll-broker/service.mjs";

// Under sudo the owner's key is in the account that called it, not in root's.
function installingAccount() {
  const { username: name, uid, gid } = userInfo();
  const caller = process.env.SUDO_USER;
  if (process.platform !== "linux" || uid !== 0 || !caller || caller === "root") return { name, uid, gid, home: homedir() };
  const row = execFileSync("getent", ["passwd", caller], { encoding: "utf8" }).trim().split(":");
  return { name: caller, uid: Number(row[2]), gid: Number(row[3]), home: row[5] };
}

const [action, ...args] = process.argv.slice(2);
try {
  const account = installingAccount();
  process.env.HOME = account.home;
  const bus = process.env.AGENT_BUS_DIR ||= join(account.home, ".agent-bus");
  let lines;
  if (action === "install") lines = await install(args, { bus, account });
  else if (action === "uninstall" && !args.length) lines = uninstall({ bus });
  else if (action === "status" && !args.length) {
    const now = await status({ bus });
    lines = now.lines;
    process.exitCode = now.ok ? 0 : 1;
  } else throw new Error("usage: " + USAGE);
  console.log(lines.join("\n"));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
