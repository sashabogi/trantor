import { accessSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Run before dispatcher imports read these files, including during restart preflight.
for (const name of ['dispatcher-policy.json', 'model-catalog.json']) {
  const path = fileURLToPath(new URL(`../configs/${name}`, import.meta.url));
  try {
    accessSync(path, constants.R_OK);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    process.stderr.write(`[trantor] hub startup failed: missing ${path}; restore configs/ from the same Trantor release alongside hub.mjs (or reinstall the npm package).\n`);
    process.exit(1);
  }
}
