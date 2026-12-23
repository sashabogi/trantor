// #17851: one check at a time on this machine. Separate from the heavy gate, whose slots the check
// itself may need while it runs.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const STALE_MS = 10 * 60_000;
const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

function dead(path, text) {
  const pid = Number(text.split(" ")[0]);
  if (!(pid > 0)) return true;
  try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") return true; }
  try { return Date.now() - statSync(path).mtimeMs > STALE_MS; } catch { return false; }
}

// Two waiters can both see a dead holder. The rename lets one of them take the old file away, and
// the text shows whether it took a new holder's file by mistake.
function clear(path, text) {
  const aside = `${path}.${process.pid}`;
  try { renameSync(path, aside); } catch { return; }
  if (read(aside) !== text) {
    try { writeFileSync(path, read(aside), { flag: "wx", mode: 0o600 }); } catch { /* somebody else holds it by now */ }
  }
  try { unlinkSync(aside); } catch { /* already gone */ }
}

/// Waits its turn. stopReason is asked while waiting, and its answer ends the wait.
export async function takeLock(path, { stopReason = async () => "", waitMs = 60 * 60_000, tickMs = 2000 } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const mine = `${process.pid} ${randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + waitMs;
  for (let suspect = "";;) {
    try {
      writeFileSync(path, mine, { flag: "wx", mode: 0o600 });
      return holder(path, mine);
    } catch (error) { if (error.code !== "EEXIST") throw error; }
    const text = read(path);
    // Seen dead twice in a row: a holder that is just writing its file reads as empty once.
    if (text === suspect && dead(path, text)) { clear(path, text); suspect = ""; continue; }
    suspect = text;
    const stopped = await stopReason();
    if (stopped) return { stopped };
    if (Date.now() >= deadline) return { busy: true };
    await new Promise(done => setTimeout(done, dead(path, text) ? 50 : tickMs));
  }
}

function holder(path, mine) {
  const beat = setInterval(() => { try { utimesSync(path, new Date(), new Date()); } catch { /* released */ } }, 30_000);
  beat.unref();
  return { release() { clearInterval(beat); if (read(path) === mine) unlinkSync(path); } };
}
