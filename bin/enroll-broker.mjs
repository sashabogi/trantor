#!/usr/bin/env node
// The enrolment service itself. systemd starts it, see lib/enroll-broker/service.mjs.
import { readFileSync } from "node:fs";
import { createBroker } from "../lib/enroll-broker/server.mjs";

const broker = createBroker(JSON.parse(readFileSync(process.argv[2], "utf8")));
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => broker.close().then(() => process.exit(0)));
try {
  await broker.listen();
  console.log("listening");
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
