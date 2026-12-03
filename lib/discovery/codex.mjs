import { spawn } from "node:child_process";
import { z } from "zod";
import { modelId, result } from "./common.mjs";

const pageSchema = z.object({ data: z.array(z.object({ id: modelId, model: modelId })), nextCursor: z.string().nullable().optional() });

export function listModels(ctx) {
  return new Promise((resolve, reject) => {
    const child = spawn("codex", ["app-server"], { cwd: ctx.cwd, env: ctx.env, stdio: ["pipe", "pipe", "ignore"] });
    let buffer = "", bytes = 0, requestId = 0, outcome = null, failure = null, stopped = false;
    const entries = [], cursors = new Set();
    let forceKill;
    const timer = setTimeout(() => finish(new Error("Codex model/list timed out")), ctx.timeoutMs);
    function finish(error, models = null) {
      if (stopped) return;
      stopped = true;
      failure = error;
      outcome = models;
      clearTimeout(timer);
      child.stdin.end();
      child.kill("SIGTERM");
      forceKill = setTimeout(() => child.kill("SIGKILL"), 250);
    }
    function send(message) { child.stdin.write(`${JSON.stringify(message)}\n`); }
    function next(cursor = null) {
      requestId++;
      send({ id: requestId, method: "model/list", params: { limit: 100, cursor, includeHidden: true } });
    }
    child.on("error", () => finish(new Error("Codex app-server could not start")));
    child.stdin.on("error", () => finish(new Error("Codex app-server input closed")));
    child.on("close", () => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      if (failure) reject(failure);
      else if (outcome) resolve(outcome);
      else reject(new Error("Codex app-server exited before model/list completed"));
    });
    child.stdout.on("data", chunk => {
      if (stopped) return;
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) return finish(new Error("Codex model/list exceeded output limit"));
      buffer += chunk.toString();
      let newline;
      while (!stopped && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (message.id !== requestId) continue;
          if (message.error) return finish(new Error("Codex app-server rejected discovery request"));
          if (requestId === 0) {
            if (!message.result) throw new Error("Missing initialize result");
            send({ method: "initialized" });
            next();
          } else {
            const page = pageSchema.parse(message.result);
            entries.push(...page.data.map(model => ({ id: model.model, aliases: [model.id] })));
            if (!page.nextCursor) return finish(null, entries);
            if (cursors.has(page.nextCursor) || cursors.size >= 100) return finish(new Error("Codex model/list pagination did not advance"));
            cursors.add(page.nextCursor);
            next(page.nextCursor);
          }
        } catch { finish(new Error("Codex app-server returned malformed discovery data")); }
      }
    });
    send({ id: 0, method: "initialize", params: { clientInfo: { name: "trantor_models", version: "1.0.0" } } });
  });
}

export async function discover(ctx) {
  return result("codex", await ctx.codexModels(ctx), "codex app-server model/list", ctx, "listed",
    "Codex picker catalog (may be cached by Codex); entitlement and inference have not been checked");
}
