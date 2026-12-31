// #19194: RunPod by its REST API v2 (docs.runpod.io/api-reference-v2). Every provider offers the same eight:
// name, balances, prices, price, start, look, list and end. Machine: { machineId, name, status, priceHour, startedAt, ssh, account }.
import { rentalService } from "./http.mjs";
import { STOP_LATER_MS } from "./money.mjs";

const API = "https://api.runpod.io";
const DISK_GB_HOUR = 0.1 / 730; // container disk: $0.10 per GB and month, on top of the compute price
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

export function runpod({ key, api = process.env.TRANTOR_RUNPOD_API || API, request, pause } = {}) {
  const { steady, endFor } = rentalService({ name: "RunPod", home: API, api, variable: "TRANTOR_RUNPOD_API", key, reason: answer => answer.detail || answer.title, request, pause });

  const machine = pod => {
    const { host = "", port = 0 } = pod.ssh?.direct ?? {};
    return { machineId: pod.id, name: pod.name, status: pod.status, gpu: pod.gpu?.id || "", priceHour: pod.cost + (pod.disk || 0) * DISK_GB_HOUR, account: "",
      startedAt: Date.parse(pod.createdAt) || 0, ssh: HOST.test(host) && port > 0 && port < 65536 ? { host, port } : null };
  };

  async function look(machineId) {
    try { return machine(await steady("GET", `/v2/pods/${encodeURIComponent(machineId)}`)); }
    catch (error) { if (error.status === 404) return null; throw error; }
  }

  async function list() {
    const pods = [];
    for (let cursor = ""; ;) {
      const page = await steady("GET", `/v2/pods${cursor && `?cursor=${encodeURIComponent(cursor)}`}`);
      pods.push(...page.pods);
      cursor = page.pagination?.nextCursor || "";
      if (!cursor) return pods.map(machine);
    }
  }

  // Only cards in RunPod's own data centers, never a stranger's machine.
  const cards = async () => (await steady("GET", "/v2/catalog/gpus")).gpus.filter(gpu => gpu.secure && gpu.price.secure > 0);

  return {
    id: "runpod", name: "RunPod",
    look, list,

    async balances() {
      const { balanceAmount } = await steady("GET", "/v2/billing/balance");
      return [{ name: "", amount: balanceAmount }];
    },
    prices: async () => (await cards()).map(gpu => ({ gpu: gpu.name, hour: gpu.price.secure })),

    /** { gpu, priceHour } for a graphics card named as people name it ("RTX 5090") or by RunPod's id. */
    async price(wanted, { disk }) {
      const gpus = await cards(), same = name => String(name).toLowerCase() === wanted.toLowerCase();
      const found = gpus.find(gpu => same(gpu.name) || same(gpu.id));
      if (!found) throw new Error(`RunPod has no "${wanted}" in its own data centers. It has: ${gpus.map(gpu => gpu.name).join(", ")}`);
      return { gpu: found.id, priceHour: found.price.secure + disk * DISK_GB_HOUR };
    },

    /** The machine deletes itself when its first process ends, and RunPod stops it at a set time whatever happens. */
    start({ id, name, offer, image, disk, script, publicKey, deadline }) {
      return steady("POST", "/v2/pods", { headers: { "idempotency-key": id }, body: {
        name, image, disk, cloud: "SECURE", gpu: { id: offer.gpu, count: 1 }, ports: ["22/tcp"],
        entrypoint: ["/bin/bash", "-c"], cmd: [script], env: { PUBLIC_KEY: publicKey },
        restarts: { policy: "NEVER", terminateOnExit: true }, stopAt: new Date(deadline + STOP_LATER_MS).toISOString(),
      } }).then(machine);
    },

    /** true once RunPod itself no longer has the machine. */
    end: machineId => endFor(`/v2/pods/${encodeURIComponent(machineId)}`, async () => {
      const left = await look(machineId);
      return !left || left.status === "TERMINATED";
    }),
  };
}
