// #17858: a runner prints to a window that can close under it. Every later print then fails, and an
// unheard stream error becomes an uncaught exception whose handler prints again, without end.
export function watchOutput(stdout = process.stdout, stderr = process.stderr) {
  const output = { gone: "" };
  stdout.on("error", error => { output.gone ||= error?.code || "closed"; });
  stderr.on("error", () => {});
  return output;
}

/// One line for the seat's log file and the bus, since the window cannot show it.
export function goneText({ session, owed = 0, revive }) {
  const kept = owed ? ` ${owed} message${owed === 1 ? " is" : "s are"} kept for its next start.` : "";
  return `${session} stopped because its window closed.${kept} Start it again with: ${revive}`;
}
