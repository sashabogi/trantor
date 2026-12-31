// #18253: the process that runs a job for `trantor run`, on this machine or, shipped with the files, on
// another one. It ends the job as soon as its caller is gone, however the caller went.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../is-main.mjs";
import { installDeps } from "./deps.mjs";
import { markUsed, openFolder, removeOld } from "./folder.mjs";
import { runJob } from "./job.mjs";
import { hear, teller } from "./link.mjs";

const OUTPUT = ["ignore", "inherit", "inherit"];

async function runHere(order, signal, say) {
  const env = { ...process.env, ...order.env };
  return runJob({ env, limitMs: order.limitMs, signal, say }, run => run(order.command, { cwd: order.cwd, stdio: OUTPUT }));
}

async function runSynced(order, folder, signal, say) {
  const { dir, tree } = folder, cwd = join(tree, order.cwd);
  mkdirSync(cwd, { recursive: true });
  const job = { env: { ...process.env, ...order.env }, limitMs: order.limitMs, signal, say };
  return runJob(job, async run => {
    const { env, failed } = await installDeps({ folder: dir, tree, cwd, env: job.env, say, run });
    return failed ?? run(order.command, { cwd, stdio: OUTPUT, env });
  });
}

// The runner's own copy lies in a folder of its own beside the projects and ages the same way.
const ownFolder = () => dirname(dirname(dirname(fileURLToPath(import.meta.url))));

async function serve(order, ears, tell) {
  const say = text => { if (ears.signal.reason !== "lost") tell({ say: text }); };
  // From here on the output is the job's, no longer that of a login shell.
  tell({ begin: true });
  if (order.here) return tell({ done: await runHere(order, ears.signal, say) });
  markUsed(ownFolder());
  const folder = await openFolder({ ...order, signal: ears.signal, say });
  if (!folder) return;
  try {
    folder.prepare(order);
    tell({ ready: folder.tree });
    const [go] = await Promise.all([ears.next(), removeOld(order.root, Date.now(), order.copyKeepMs)]);
    if (!go) return;
    folder.makeLinks(order.links);
    const began = Date.now(), result = await runSynced(order, folder, ears.signal, say);
    if (ears.signal.reason === "lost") return;
    const found = order.get.filter(path => folder.hasResult(path, result.exit === 0 ? 0 : began));
    tell({ done: { ...result, found } });
    // The caller confirms the fetch with {fetched} — read to keep the farewell handshake. The copy
    // itself stays: its packages and caches serve the next run of this checkout (#19274 G), and
    // the sweep removes a folder no run has used for a day.
    if (!result.stopped) await ears.next();
  } finally { folder.close(); }
}

if (isMain(import.meta.url)) {
  const ears = hear();
  const order = await ears.next();
  if (order) await serve(order, ears, teller(order.token)).catch(error => {
    if (ears.signal.reason !== "lost") teller(order.token)({ failed: error.message });
    process.exitCode = 1;
  });
  process.exit();
}
