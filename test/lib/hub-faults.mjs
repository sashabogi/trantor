// Loaded into a test hub with --import. The test writes one word into the file HUB_FAULT names, and the hub dies
// or fails there. Words: "<path>:<step>" with step arrives, before-save, after-save, before-answer or after-answer,
// "fail-saves", "stuck-saves" for a database that answers only after the word is gone, and for the save of one key a
// connection cut at COMMIT: "cut <key>" where Postgres kept it, "cut-down <key>" where it can't be asked after that
// either, "lose <key>" where the COMMIT never arrived.
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports, createRequire } from "node:module";

const word = () => { try { return fs.readFileSync(process.env.HUB_FAULT, "utf8").trim(); } catch { return ""; } };
let path = "";
const at = step => { if (path && word() === path + ":" + step) process.kill(process.pid, "SIGKILL"); };

const createServer = http.createServer;
http.createServer = (...args) => {
  const server = createServer(...args);
  server.prependListener("request", (request, response) => {
    if (request.method !== "POST" || !["/invite", "/enroll"].includes(request.url)) return;
    path = request.url;
    at("arrives");
    const end = response.end;
    response.end = (...rest) => { at("before-answer"); response.once("finish", () => setImmediate(at, "after-answer")); return end.apply(response, rest); };
  });
  return server;
};

const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (!String(to).endsWith("bus.json")) return rename(from, to);
  if (word() === "fail-saves") throw new Error("disk full");
  at("before-save");
  rename(from, to);
  at("after-save");
};
syncBuiltinESMExports();

const { Client } = createRequire(import.meta.url)("pg");
const query = Client.prototype.query;
let cutFor = "";
Client.prototype.query = function (text, ...rest) {
  const [fault, key] = word().split(" ");
  if (text === "BEGIN") this.savesKey = "";
  if (key && String(text).includes("INSERT INTO identities") && JSON.stringify(rest).includes(key)) this.savesKey = key;
  if (fault === "cut-down" && cutFor === key && String(text).includes("txid_status")) return Promise.reject(new Error("no route to the database"));
  if (text !== "COMMIT") return query.call(this, text, ...rest);
  return (async () => {
    if (fault === "fail-saves") throw new Error("the database is gone");
    while (word() === "stuck-saves") await new Promise(resolve => setTimeout(resolve, 20));
    if (key && this.savesKey === key && cutFor !== key) {
      cutFor = key;
      if (fault !== "lose") await query.call(this, text, ...rest);
      this.connection.stream.destroy();
      throw new Error("Connection terminated unexpectedly");
    }
    at("before-save");
    const result = await query.call(this, text, ...rest);
    at("after-save");
    return result;
  })();
};
