// #19232: Vast.ai by its REST API (docs.vast.ai/api-reference), with every account this computer has a key for.
// It is a marketplace: most machines belong to strangers. Without `anyHost` only offers from data centers count.
import { rentalService } from "./http.mjs";
import { cheapestOf } from "./providers.mjs";

const API = "https://console.vast.ai";
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
/** Hosts charge for traffic too, up to dollars per GB. The money limit counts only time, so dear traffic is left out. */
const TRAFFIC_GB = 0.02;
/** Offers up to this much dearer than the cheapest are second choices. */
const SPREAD = 1.15;
const OVER = new Set(["exited", "unknown", "offline", "stopped"]);
const NO_LONGER = new Set([400, 404, 410]);
// People write "RTX PRO 6000", Vast.ai "RTX PRO 6000 S".
const plain = name => String(name).toLowerCase().replaceAll("_", " ").trim();
const fits = (name, wanted) => plain(name) === plain(wanted) || plain(name).startsWith(`${plain(wanted)} `);

/** Runs at the end of the machine's first process. Vast.ai keeps an ended machine and bills its disk, so it deletes itself,
 *  with the key Vast.ai gives every machine for itself alone. The job never sees that key. */
const GOODBYE = {
  first: `own=$CONTAINER_ID; ownkey=$CONTAINER_API_KEY; unset CONTAINER_API_KEY`,
  last: `for again in 1 2 3 4 5 6 7 8 9 10 11 12; do
  curl -fsS -m 20 -X DELETE -H "Authorization: Bearer $ownkey" "${API}/api/v0/instances/$own/" && sleep 30
  sleep 10
done`,
};

export function vast({ accounts, api = process.env.TRANTOR_VAST_API || API, request, pause } = {}) {
  const doors = accounts.map(({ name, key }) => ({ name, ...rentalService({ name: "Vast.ai", home: API, api, variable: "TRANTOR_VAST_API", key, reason: answer => answer.msg || answer.error, request, pause }) }));
  const homes = new Map(); // machine -> the account it runs on

  const machine = (door, row) => {
    const port = Number(row.ports?.["22/tcp"]?.[0]?.HostPort), host = String(row.public_ipaddr ?? "").trim();
    homes.set(String(row.id), door);
    return { machineId: String(row.id), name: row.label || "", status: OVER.has(row.actual_status) ? "EXITED" : row.actual_status === "running" ? "RUNNING" : "PROVISIONING",
      gpu: row.gpu_name || "", priceHour: row.dph_total ?? 0, startedAt: (row.start_date || 0) * 1000, account: door.name, ssh: HOST.test(host) && port > 0 && port < 65536 ? { host, port } : null };
  };

  async function listOf(door) {
    const rows = [];
    for (let after = ""; ;) {
      const page = await door.steady("GET", `/api/v1/instances/?limit=25${after && `&after_token=${encodeURIComponent(after)}`}`);
      rows.push(...page.instances);
      after = page.next_token || "";
      if (!after) return rows.map(row => machine(door, row));
    }
  }
  const list = async () => (await Promise.all(doors.map(listOf))).flat();
  async function homeOf(machineId) {
    if (!homes.has(machineId)) await list();
    return homes.get(machineId);
  }

  const offers = async (door, { disk, anyHost = false, limit = 500 }) => (await door.steady("POST", "/api/v0/bundles/", { body: {
    type: "ondemand", limit, order: [["dph_total", "asc"]], allocated_storage: disk, num_gpus: { eq: 1 }, verified: { eq: true }, rentable: { eq: true }, rented: { eq: false },
    direct_port_count: { gte: 1 }, disk_space: { gte: disk }, inet_down_cost: { lte: TRAFFIC_GB }, inet_up_cost: { lte: TRAFFIC_GB }, ...(!anyHost && { datacenter: { eq: true } }),
  } })).offers.filter(offer => offer.dph_total > 0);

  return {
    id: "vast", name: "Vast.ai", goodbye: GOODBYE,
    list,

    balances: () => Promise.all(doors.map(async door => {
      const { credit, balance } = await door.steady("GET", "/api/v0/users/current/");
      return { name: door.name, amount: credit ?? balance };
    })),

    /** The cheapest data center offer of each card. */
    async prices() {
      const found = Map.groupBy(await offers(doors[0], { disk: 40 }), offer => offer.gpu_name);
      return [...found].map(([gpu, rows]) => ({ gpu, hour: cheapestOf(rows.map(row => ({ hour: row.dph_total }))).hour }));
    },

    /** The cheapest offers of this card, and the price of the dearest among them, so any of them stays within what was checked. Which account pays is decided afterwards, by its balance. */
    async price(wanted, { disk, anyHost }) {
      const all = await offers(doors[0], { disk, anyHost }), mine = all.filter(offer => fits(offer.gpu_name, wanted)).sort((a, b) => a.dph_total - b.dph_total);
      const found = mine.filter(offer => offer.dph_total <= mine[0].dph_total * SPREAD).slice(0, 5);
      if (found.length) return { gpu: found[0].gpu_name, priceHour: found.at(-1).dph_total, offers: found.map(offer => ({ id: offer.id, hour: offer.dph_total })) };
      const names = [...new Set(all.map(offer => offer.gpu_name))].slice(0, 20).join(", ") || "nothing";
      throw new Error(`Vast.ai has no "${wanted}" ${anyHost ? "right now" : "in a data center right now. --any-host also takes machines of private people, never for private files"}. It has: ${names}`);
    },

    /** Somebody else may take an offer first. The next one is tried only after a clear no: an order without an answer may have been filled. */
    async start({ name, offer, image, disk, script, publicKey, account }) {
      const door = doors.find(one => one.name === account);
      let refused;
      for (const { id, hour } of offer.offers) {
        try {
          const made = await door.call("PUT", `/api/v0/asks/${id}/`, { body: { client_id: "me", image, disk, label: name, runtype: "args", args: ["/bin/bash", "-c", script],
            env: { PUBLIC_KEY: publicKey, "-p 22:22": "1" }, target_state: "running", cancel_unavail: true } });
          homes.set(String(made.new_contract), door);
          return { machineId: String(made.new_contract), name, status: "PROVISIONING", priceHour: hour, account, ssh: null };
        } catch (error) {
          if (!NO_LONGER.has(error.status)) throw error;
          refused = error;
        }
      }
      throw refused;
    },

    async look(machineId) {
      const door = await homeOf(machineId);
      if (!door) return null;
      try {
        const { instances: row } = await door.steady("GET", `/api/v0/instances/${encodeURIComponent(machineId)}/`);
        return row ? machine(door, row) : null;
      } catch (error) { if (error.status === 404) return null; throw error; }
    },

    /** true once Vast.ai no longer lists the machine. A stopped one still costs, so only deleted counts. */
    async end(machineId) {
      const door = await homeOf(machineId);
      if (!door) return true;
      return door.endFor(`/api/v0/instances/${encodeURIComponent(machineId)}/`, async () => !(await listOf(door)).some(row => row.machineId === machineId));
    },
  };
}
