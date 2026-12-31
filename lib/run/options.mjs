// #18253: the command line of `trantor run`.
export const DEFAULT_LIMIT = "30m";
const UNITS = { s: 1000, m: 60_000, h: 3_600_000 };
const MAX_MS = 24 * UNITS.h;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseLimit(text) {
  const [, count, unit] = /^(\d+)(s|m|h)$/.exec(text) ?? [];
  const ms = Number(count) * UNITS[unit];
  if (!(ms > 0 && ms <= MAX_MS)) throw new Error(`--timeout takes a time such as 90s, 30m or 2h, 24h at most (got "${text}")`);
  return ms;
}

export function parseRunArgs(argv, env = process.env) {
  const cut = argv.indexOf("--");
  const options = { machine: "", get: [], env: {}, limit: DEFAULT_LIMIT, wait: "10m", waitGiven: false, json: false, command: cut < 0 ? [] : argv.slice(cut + 1) };
  const flags = cut < 0 ? [...argv] : argv.slice(0, cut);
  const valueOf = flag => {
    const value = flags.shift();
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    return value;
  };
  const take = {
    "--machine": flag => { options.machine = valueOf(flag); },
    "--get": flag => { options.get.push(valueOf(flag)); },
    "--timeout": flag => { options.limit = valueOf(flag); },
    // #19113: with no machine free, how long to wait for one before saying so. 0s refuses at once.
    "--wait": flag => { options.wait = valueOf(flag); options.waitGiven = true; },
    "--json": () => { options.json = true; },
    "--env": flag => {
      const name = valueOf(flag);
      if (!ENV_NAME.test(name)) throw new Error("--env takes the name of a variable, never its value");
      if (env[name] === undefined) throw new Error(`--env ${name}: this variable is not set here`);
      options.env[name] = env[name];
    },
  };
  while (flags.length) {
    const flag = flags.shift();
    if (!Object.hasOwn(take, flag)) throw new Error(flag.startsWith("-") ? `unknown flag '${flag}'` : `put the command after --, for example: trantor run -- ${[flag, ...flags].join(" ")}`);
    take[flag](flag);
  }
  if (!options.command.length) throw new Error("no command given after --");
  const waitMs = parseWait(options.wait);
  return { ...options, limitMs: parseLimit(options.limit), waitMs };
}

export function parseWait(text) {
  const [, count, unit] = /^(\d+)(s|m|h)$/.exec(text) ?? [];
  const ms = Number(count) * UNITS[unit];
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_MS) throw new Error(`--wait takes a time such as 90s, 10m or 1h, 24h at most (got "${text}")`);
  return ms;
}
