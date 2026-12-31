// A stand-in for Vast.ai's REST API, answers as docs.vast.ai describes them (#19232). Nothing is rented.
import http from "node:http";

export const KEYS = { primary: "stand-in-vast-primary-0123", secondary: "stand-in-vast-secondary-0123" };

const offer = (id, gpu_name, dph_total, datacenter) => ({ id, gpu_name, dph_total, datacenter });

export async function startVast() {
  const state = { calls: [], machines: new Map(), credit: { primary: 2.52, secondary: 18.7 }, taken: new Set(), loseCreate: false, ssh: true, keepAfterDelete: false,
    offers: [offer(11, "RTX 5090", 0.3, false), offer(12, "RTX 5090", 0.5, true), offer(13, "RTX 5090", 0.55, true), offer(14, "RTX 5090", 0.9, true), offer(15, "RTX PRO 6000 S", 1.2, true)] };
  let made = 7000;
  state.add = (label, account = "primary", more = {}) => {
    const row = { id: ++made, label, account, actual_status: "running", dph_total: 0.5, gpu_name: "RTX 5090", start_date: Date.now() / 1000, public_ipaddr: "127.0.0.1 ", ports: null, ...more };
    state.machines.set(String(row.id), row);
    return row;
  };
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", chunk => (text += chunk));
    req.on("end", () => {
      const { pathname } = new URL(req.url, "http://x"), body = text ? JSON.parse(text) : null, id = pathname.split("/")[4];
      const account = Object.keys(KEYS).find(name => req.headers.authorization === `Bearer ${KEYS[name]}`);
      state.calls.push({ method: req.method, path: pathname, body, account });
      const reply = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (!account) return reply(401, { success: false, error: "auth_error", msg: `Invalid user key ${req.headers.authorization}` });
      if (pathname === "/api/v0/users/current/") return state.credit[account] === null ? reply(403, { success: false, msg: "not allowed" }) : reply(200, { id: 1, email: "pat@example.invalid", balance: 0, credit: state.credit[account] });
      if (pathname === "/api/v0/bundles/") return reply(200, { offers: state.offers.filter(one => !body.datacenter?.eq || one.datacenter).map(one => ({ ...one, datacenter: undefined })) });
      if (req.method === "PUT") {
        const found = state.offers.find(one => one.id === Number(id));
        if (state.taken.has(found.id)) return reply(410, { success: false, error: "no_such_ask", msg: `Instance type ${id} is no longer available.` });
        const row = state.add(body.label, account, { actual_status: "loading", dph_total: found.dph_total });
        if (state.loseCreate) return req.socket.destroy();
        return reply(200, { success: true, new_contract: row.id, instance_api_key: "only-for-the-machine" });
      }
      const mine = [...state.machines.values()].filter(row => row.account === account);
      if (pathname === "/api/v1/instances/") return reply(200, { success: true, instances: mine, next_token: null });
      const row = mine.find(one => String(one.id) === id);
      if (req.method === "DELETE") {
        if (!row) return reply(404, { success: false, error: "not_found", msg: "Instance not found" });
        if (!state.keepAfterDelete) state.machines.delete(id);
        return reply(200, { success: true });
      }
      if (row && state.ssh) Object.assign(row, { actual_status: "running", ports: { "22/tcp": [{ HostIp: "0.0.0.0", HostPort: "2222" }] } });
      return reply(200, { instances: row ?? null });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  return { state, url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(done => { server.closeAllConnections(); server.close(done); }) };
}
