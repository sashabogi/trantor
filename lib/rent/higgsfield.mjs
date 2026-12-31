// #19232: Higgsfield's credits, read with its own command line (github.com/higgsfield-ai/cli) when somebody signed in there.
// That command reads the balance but rents no machines: those start only from a Claude session with the Higgsfield connector.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** A service of the system starts with a short PATH, so the places its installers use are added. */
const path = () => [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")].filter(Boolean).join(delimiter);

const accountStatus = () => new Promise((done, fail) => {
  const asked = execFile("higgsfield", ["account", "status", "--json"], { env: { ...process.env, PATH: path() }, timeout: 20_000, maxBuffer: 1024 * 1024 }, (error, out) => (error ? fail(error) : done(out)));
  asked.stdin?.on("error", () => {}); // gone before it could be closed
  asked.stdin?.end();
});

export const creditsReader = ({ ask = accountStatus } = {}) => ({
  id: "higgsfield",
  /** null without the command or without a sign-in: then a session says the number, and this computer keeps quiet about it. */
  async balances() {
    const text = await ask().catch(() => null);
    if (text === null) return null;
    const { credits } = JSON.parse(text);
    if (!Number.isFinite(credits)) throw new Error("the Higgsfield command answered without a number of credits");
    return [{ name: "", amount: credits }];
  },
});
