// Loaded only by spawnRunner's explicit --import, never by production seat launches.
// Reparenting changes ppid even if the old PID is later reused. Check the spawning
// test's PID, not a snapshot taken after startup (the test may already be gone).
const parent = Number(new URL(import.meta.url).searchParams.get('parent'));
if (Number.isSafeInteger(parent) && parent > 1) {
  const check = () => {
    if (process.ppid === parent) return;
    process.stderr.write('[test-runner] owning test process exited; stopping runner\n');
    process.exit(0);
  };
  check();
  setInterval(check, 250).unref();
}
