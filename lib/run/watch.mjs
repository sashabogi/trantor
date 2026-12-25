// #18253: ends a job whose runner was killed and could not do it. It reads a pipe that only closes when the
// runner is gone; after a clean end there is nothing left to find.
import { stopTree } from "../process-tree.mjs";

process.stdin.resume();
process.stdin.once("close", async () => {
  await stopTree({ mark: process.argv[2] });
  process.exit();
});
