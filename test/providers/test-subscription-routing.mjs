// #14900: coding-plan routing must not weaken metered-provider price checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../../", import.meta.url));
test("subscription routing and metered price boundaries", () => {
  const output = join(root, ".agent-bus-out");
  mkdirSync(output, { recursive: true });
  const config = mkdtempSync(join(output, "routing-"));
  try {
    writeFileSync(join(config, "registry.json"), JSON.stringify({ providers: {}, models: {}, tasks: {} }));
    const route = (provider, caps, candidates = ["glm-5.3", "glm-5.3-flash", "glm-5.4"]) => {
      writeFileSync(join(config, "capabilities.json"), JSON.stringify(caps));
      const r = spawnSync("python3", [join(root, "engine/bin/scrooge"), "route",
        "--provider", provider, "--candidates", candidates.map(m => provider + "/" + m).join(" "),
        "-t", "code", "-d", "medium", "--json"], {
        env: { ...process.env, SCROOGE_HOME: config }, encoding: "utf8",
      });
      return { status: r.status, value: JSON.parse(r.stdout) };
    };
    const noScores = route("zai-coding-plan", {});
    assert.equal(noScores.status, 0);
    assert.equal(noScores.value.qualified, "zai-coding-plan/glm-5.4");
    assert.match(noScores.value.why, /zero marginal token cost.*newest-version/);
    const unpricedScores = route("zai-coding-plan", {
      "glm-5.3": { coding: 90 }, "glm-5.4": { coding: 80 },
    });
    assert.equal(unpricedScores.status, 0);
    assert.equal(unpricedScores.value.model, "glm-5.3");
    assert.equal(unpricedScores.value.weighed, true);
    const scored = route("zai-coding-plan", {
      "glm-5.3": { coding: 90, cost_in: 100, cost_out: 100 },
      "glm-5.4": { coding: 80, cost_in: 0.1, cost_out: 0.1 },
    });
    assert.equal(scored.status, 0);
    assert.equal(scored.value.model, "glm-5.3");
    assert.equal(scored.value.weighed, true);
    for (const provider of ["zai", "openrouter", "unknown-coding-plan"]) {
      const metered = route(provider, {});
      assert.equal(metered.status, 2);
      assert.match(metered.value.error, /no priced candidate/);
    }
    const priced = route("openrouter", { "glm-5.3": { cost_in: 1, cost_out: 2 } });
    assert.equal(priced.status, 0);
    assert.equal(priced.value.model, "glm-5.3");
    assert.equal(route("zai-coding-plan", {}, []).status, 2);
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
});
