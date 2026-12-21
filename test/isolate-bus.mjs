import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installSystemdStub } from "./lib/systemd-stub.mjs";

// The live orchestration policy belongs to the operator, not test children.
delete process.env.TRANTOR_ORCHESTRATION_FILE;

// A standalone suite gets the same isolation as a runner child, before app imports cache paths.
const out = fileURLToPath(new URL("../.agent-bus-out/", import.meta.url));
mkdirSync(out, { recursive: true });
process.env.GIT_CEILING_DIRECTORIES = out.replace(/\/$/, "");
const home = mkdtempSync(join(out, "test-home-"));
process.env.HOME = home;
process.env.TMPDIR = join(home, "tmp");
mkdirSync(process.env.TMPDIR, { recursive: true });
// Fixtures need the same project and module boundaries as a temp directory outside the checkout.
mkdirSync(join(process.env.TMPDIR, ".git"));
writeFileSync(join(process.env.TMPDIR, "package.json"), '{"type":"commonjs"}');
process.env.AGENT_BUS_DIR = join(home, ".agent-bus");
process.env.TRANTOR_NO_KEYCHAIN = "1";
process.env.TRANTOR_SECRETS_BACKEND = "file";
mkdirSync(process.env.AGENT_BUS_DIR, { recursive: true });
// Runner drills must never create scopes or stop units on the host manager.
process.env.PATH = `${installSystemdStub(join(home, "systemd-bin"))}:${process.env.PATH}`;
process.once("exit", () => rmSync(home, { recursive: true, force: true }));
