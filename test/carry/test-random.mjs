// #17754: replayable hand-backs. Only a checkout or a backup in the public listing counts as a copy.
import { PROJECT, cloned, ok, saved, started } from "./_world.mjs";
import { interrupt } from "./_interrupt.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as carry from "../../lib/carry.mjs";

test("random two-clone swaps edits renames and kills retain every saved byte", { timeout: 240000 }, async t => {
  let seed = Number(process.env.CARRY_SEED ?? randomBytes(4).readUInt32LE());
  t.diagnostic("CARRY_SEED=" + seed);
  const random = max => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * max / 4294967296);
  };
  const { laptop, desk } = cloned(started());
  let source = laptop, target = desk;
  const expected = new Set(), loose = ["first", "second", "third", "fourth"];
  const remember = (path, round) => {
    const text = source.name + "-" + round + "-" + random(1 << 30);
    source.put(path, text);
    expected.add(text);
  };
  for (let n = 0; n < 8; n++) {
    remember("README.txt", n);
    remember("src/app.js", n);
    if (n) {
      const which = random(loose.length);
      const renamed = "renamed-" + n;
      renameSync(source.at(loose[which]), source.at(renamed));
      loose[which] = renamed;
    }
    for (const path of loose) if (!n || random(2)) remember(path, n);
    rmSync(source.at("swap"), { force: true, recursive: true });
    remember(n % 2 ? "swap/item" : "swap", n);
    if (random(2)) source.git("add", "-A");
    await saved(source);
    if (n % 2 === 0 || random(2)) await interrupt(target, "", 1 + random(2));
    const row = ok(await target.restore(), "restored");
    assert.ok(row.verified);
    for (const path of [...loose, "README.txt", "src/app.js", n % 2 ? "swap/item" : "swap"]) {
      assert.equal(target.read(path), source.read(path));
    }
    [source, target] = [target, source];
  }
  const found = new Set();
  for (const m of [source, target]) {
    for (const path of [...loose, "README.txt", "src/app.js", "swap/item"]) found.add(m.read(path));
    const listing = ok(await carry.carryBackups({ project: PROJECT, env: m.env }), "ok");
    for (const backup of listing.backups) {
      if (!backup.ref) continue;
      const paths = m.git('--git-dir', backup.dir, 'ls-tree', '-r', '--name-only', backup.ref).split('\n');
      for (const path of paths) found.add(m.git('--git-dir', backup.dir, 'show', `${backup.ref}:${path}`));
    }
  }
  assert.deepEqual([...expected].filter(value => !found.has(value)), []);
});
