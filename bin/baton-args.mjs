import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handoffDir } from "../lib/project.mjs";
import { asRecord, asString } from "../lib/decode.mjs";

const USAGE = "usage: trantor handoff [--baton] [--latest] [--force] [--write-only] [--reason <text>]\n"
  + "       trantor handoff show <id> | --help\n"
  + "show prints the existing JSON record without claiming, writing or passing a baton.";

// Inspection and invalid arguments must exit before stdin can select a writer or arm a baton.
export async function checkHandoffArgs(args = process.argv.slice(2)) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  try {
    if (args[0] === "show") {
      if (args.length !== 2 || !/^[A-Za-z0-9][A-Za-z0-9_.-]*-\d+$/.test(args[1])) {
        throw new Error("show requires exactly one handoff id (no path)");
      }
      const file = join(handoffDir(), `${args[1]}.json`);
      const text = readFileSync(file, "utf8"), record = asRecord(JSON.parse(text));
      if (record?.id !== args[1] || asString(record.summary) === null) throw new Error("not a handoff record");
      await new Promise((resolve, reject) => process.stdout.write(text + "\n", error => error ? reject(error) : resolve()));
      process.exit(0);
    }
    const flags = new Set(["--baton", "--latest", "--force", "--write-only", "--beside-helpers"]);
    for (let i = 0; i < args.length; i++) {
      if (flags.has(args[i])) continue;
      if (args[i] === "--reason") {
        const reason = args[++i];
        if (reason?.trim() && !reason.startsWith("-")) continue;
        throw new Error("--reason requires text");
      }
      throw new Error(`unsupported handoff argument: ${args[i]}`);
    }
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exit(1);
  }
}
