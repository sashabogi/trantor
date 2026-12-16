import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfigSetting, validateConfigValue } from "../../lib/config-schema.mjs";

test("project browser sites default empty and accept explicitly named web addresses", () => {
  assert.deepEqual(resolveConfigSetting("projects.demo.sites").default, { sites: [] });
  const sites = [{ name: "Production", url: "https://example.com/" }, { name: "Local dev", url: "http://localhost:3000/" }];
  assert.deepEqual(validateConfigValue("projects.demo.sites", { sites }), { sites });
});
test("browser sites reject missing names, malformed URLs and non-web schemes", () => {
  for (const site of [{ name: "", url: "https://example.com" }, { name: "Production", url: "garbage" }, { name: "Unsafe", url: "javascript:alert(1)" }, { name: "Local file", url: "file:///tmp/a" }]) {
    assert.throws(() => validateConfigValue("projects.demo.sites", { sites: [site] }), /Invalid value/);
  }
});
