export const snapshot = { machine: "studio-mac", health: { machine: "studio-mac", memTotal: 1000, memUsed: 100, cpuPct: 2 } };
export function frame(name, text, code = 0) {
  return `CHECK\t${name}\t${Buffer.from(`${text}\nCHECK_EXIT_${code}`).toString("base64")}`;
}
export function inventory(overrides = {}, self = snapshot) {
  const fields = {
    os: ["Linux"], arch: ["x86_64"], memory: ["1000"], disk: ["2000"],
    git: ["git version 2.43.0"], git_install: ["sudo apt-get install git"],
    node: ["v22.1.0"], trantor: ["0.18.175"], herdr: ["herdr 1.0.0"],
    self: [JSON.stringify(self)], heartbeat: [JSON.stringify({ installed: true, running: true, state: "healthy" })],
    diskjob: [JSON.stringify({ installed: true, running: true, detail: "hourly LaunchAgent is loaded" })],
    agent_claude: ["", 1], agent_codex: [""], agent_kimi: ["", 1], agent_opencode: ["", 1],
    ...overrides,
  };
  return Object.entries(fields).map(([name, [text, code]]) => frame(name, text, code)).join("\n");
}
