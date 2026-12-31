// A stand-in for RunPod's REST API v2, answers as its openapi.json describes them (#19194). Nothing is rented.
import http from "node:http";

export const KEY = "stand-in-key-0123456789";

export async function startRunpod() {
  const state = { pods: new Map(), calls: [], loseCreate: 0, keepAfterDelete: false, ssh: true, price: 1.39, balance: 48.2 };
  let made = 0;
  const pod = body => ({ id: `pod${++made}x`, name: body.name, image: body.image, gpu: body.gpu, disk: body.disk, cost: state.price, cloud: body.cloud,
    status: "PROVISIONING", createdAt: new Date().toISOString(), stopAt: body.stopAt ?? null, ssh: { proxy: null, direct: null } });
  state.add = (name, more = {}) => { const row = { ...pod({ name, gpu: { id: "NVIDIA GeForce RTX 5090", count: 1 }, disk: 40 }), status: "RUNNING", ...more }; state.pods.set(row.id, row); return row; };
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", chunk => (text += chunk));
    req.on("end", () => {
      const { pathname } = new URL(req.url, "http://x"), body = text ? JSON.parse(text) : null, id = pathname.split("/")[3];
      state.calls.push({ method: req.method, path: req.url, body, headers: req.headers });
      const reply = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(value === undefined ? "" : JSON.stringify(value)); };
      if (req.headers.authorization !== `Bearer ${KEY}`) return reply(401, { title: "Unauthorized", status: 401, detail: "bad key" });
      if (pathname === "/v2/billing/balance") return state.balance === null ? reply(403, { title: "Forbidden", status: 403, detail: `the key ${KEY} has no billing:read` }) : reply(200, { balanceAmount: state.balance, billingMode: "PREPAID" });
      if (pathname === "/v2/catalog/gpus") return reply(200, { gpus: [{ id: "NVIDIA GeForce RTX 5090", name: "RTX 5090", secure: true, community: true, price: { secure: 1.39, community: 0.69 } }] });
      if (req.method === "POST" && pathname === "/v2/pods") {
        const again = [...state.pods.values()].find(row => row.order === req.headers["idempotency-key"]);
        const row = again ?? { ...pod(body), order: req.headers["idempotency-key"] };
        state.pods.set(row.id, row);
        if (state.loseCreate > 0) { state.loseCreate--; return req.socket.destroy(); }
        return reply(201, row);
      }
      if (req.method === "GET" && pathname === "/v2/pods") return reply(200, { pods: [...state.pods.values()], pagination: { nextCursor: null } });
      const row = state.pods.get(id);
      if (!row) return reply(404, { title: "Not Found", status: 404, detail: "pod not found" });
      if (req.method === "DELETE") { if (!state.keepAfterDelete) state.pods.delete(id); return reply(204); }
      if (state.ssh) Object.assign(row, { status: "RUNNING", ssh: { proxy: null, direct: { host: "127.0.0.1", port: 2222, username: "root", command: "" } } });
      return reply(200, row);
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  return { state, url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(done => { server.closeAllConnections(); server.close(done); }) };
}
