// #19194: the command line of `trantor rent run`.
import { parseLimit } from "../run/options.mjs";
import { PROVIDERS, providerOf } from "./providers.mjs";

/** RunPod's own image with CUDA and an ssh server, the one its documentation names. Vast.ai runs it too. */
export const DEFAULT_IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";

export function parseRentArgs(argv) {
  const cut = argv.indexOf("--"), flags = cut < 0 ? [...argv] : argv.slice(0, cut);
  const options = { provider: "runpod", private: false, anyHost: false, project: "", card: 0, gpu: "", max: "", image: DEFAULT_IMAGE, disk: 40, send: [], get: [], command: cut < 0 ? [] : argv.slice(cut + 1) };
  const whole = (flag, text, most) => {
    if (!/^\d+$/.test(text) || !(Number(text) > 0 && Number(text) <= most)) throw new Error(`${flag} takes a whole number up to ${most}`);
    return Number(text);
  };
  const take = {
    "--provider": text => {
      const found = providerOf(text);
      if (!found?.start) throw new Error(`--provider takes ${PROVIDERS.filter(one => one.start).map(one => one.id).join(" or ")}${found?.how ? `. ${found.name} starts another way: ${found.how}` : ""}`);
      options.provider = found.id;
    },
    "--project": text => { options.project = text; },
    "--card": text => { options.card = whole("--card", text.replace(/^#/, ""), 9_999_999); },
    "--gpu": text => { options.gpu = text; },
    "--max": text => { options.max = text; },
    "--image": text => { options.image = text; },
    "--disk": text => { options.disk = whole("--disk", text, 500); },
    "--send": text => { options.send.push(text); },
    "--get": text => { options.get.push(text); },
  };
  while (flags.length) {
    const flag = flags.shift();
    if (flag === "--private") { options.private = true; continue; }
    if (flag === "--any-host") { options.anyHost = true; continue; }
    if (!Object.hasOwn(take, flag)) throw new Error(flag.startsWith("-") ? `unknown flag '${flag}'` : "put the command after --");
    const value = flags.shift();
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    take[flag](value);
  }
  for (const [flag, value] of [["--project", options.project], ["--card", options.card], ["--gpu", options.gpu], ["--max", options.max]]) {
    if (!value) throw new Error(`${flag} is missing`);
  }
  if (options.private && options.anyHost) throw new Error("--private files never go to a machine of --any-host");
  if (!options.command.length) throw new Error("no command given after --");
  let maxMs;
  try { maxMs = parseLimit(options.max); } catch { throw new Error(`--max takes a time such as 30m or 2h, 24h at most (got "${options.max}")`); }
  if (maxMs < 5 * 60_000) throw new Error("--max must be at least 5m: a rented machine needs some minutes to start");
  return { ...options, maxMs };
}
