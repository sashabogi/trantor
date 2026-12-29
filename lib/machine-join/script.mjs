import { serviceSpec } from "../service-catalog.mjs";
import { cltInstallScript } from "../machine-setup/clt.mjs";
import { readFileSync } from "node:fs";
import { accountName, hostPublicKey, tailnetAddress } from "./validate.mjs";
import { shellQuote } from "../../bin/crew/core.mjs";

export function joinScript({ account = "agents", existingAccount = false, address, publicKey, origin, replySecret }) {
  accountName(account);
  if (!tailnetAddress(address)) throw new Error("Invalid invited address.");
  const url = new URL(origin);
  if (url.protocol !== "http:" || !tailnetAddress(url.hostname.replace(/^\[|\]$/g, "")) || !url.port || url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new Error("Invalid invitation origin.");
  if (!/^[a-f0-9]{64}$/.test(replySecret)) throw new Error("Invalid answer credential.");
  return renderScript({ ACCOUNT: account, EXISTING: existingAccount ? "yes" : "no", ADDRESS: address, PUBLIC_KEY: hostPublicKey(publicKey), ORIGIN: url.origin, REPLY_SECRET: replySecret });
}

export function previewJoinScript({ account } = {}) {
  return renderScript({ ACCOUNT: accountName(account), EXISTING: account === undefined ? "no" : "yes",
    ADDRESS: "<invited-machine-address>", PUBLIC_KEY: "<machine-public-key>", ORIGIN: "<invitation-origin>", REPLY_SECRET: "<answer-secret>" });
}

function renderScript(values) {
  values.MACHINE_LABEL = serviceSpec("machine").label.replace("{account}", values.ACCOUNT);
  return readFileSync(new URL("./setup.sh", import.meta.url), "utf8").replace("@@BOOT@@", () => cltInstallScript + "\n" + readFileSync(new URL("./boot.sh", import.meta.url), "utf8")).replace(/@@([A-Z_]+)@@/g, (_match, name) => {
    if (!Object.hasOwn(values, name)) throw new Error("Unknown script value.");
    return shellQuote(values[name]);
  });
}
