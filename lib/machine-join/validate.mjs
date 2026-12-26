import { isIP } from "node:net";
import { asString } from "../decode.mjs";

export function accountName(value = "agents") {
  if (asString(value) === null || !/^[a-z_][a-z0-9_-]{0,30}$/.test(value) || value === "root") {
    throw new Error("Use an ordinary account name: lowercase letters, digits, _ or -, starting with a letter or _ (31 characters maximum).");
  }
  return value;
}

export function ipAddress(value) {
  if (asString(value) === null || value.includes("%") || !isIP(value)) return null;
  if (value.startsWith("::ffff:") && isIP(value.slice(7)) === 4) return value.slice(7);
  return isIP(value) === 6 ? new URL(`http://[${value}]/`).hostname.slice(1, -1) : value;
}

export function tailnetAddress(value) {
  const address = ipAddress(value);
  if (!address) return null;
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return a === 100 && b >= 64 && b <= 127 ? address : null;
  }
  return address.startsWith("fd7a:115c:a1e0:") ? address : null;
}

export function invitationDevice(status, device) {
  if (status?.BackendState !== "Running") throw new Error("Connect Tailscale before inviting a machine.");
  if (!asString(device) || device.length > 256) throw new Error("Choose a Tailscale device ID.");
  const peers = Object.values(status.Peer ?? {}).filter(peer => peer?.ID === device);
  if (peers.length !== 1) throw new Error("The chosen device is not in this Tailscale network.");
  const peer = peers[0];
  const addresses = values => [...new Set((Array.isArray(values) ? values : []).map(tailnetAddress).filter(Boolean))];
  const local = addresses(status.Self?.TailscaleIPs), remote = addresses(peer.TailscaleIPs);
  if (!local.length || !remote.length || remote.some(ip => local.includes(ip))) throw new Error("The invitation needs distinct local and remote Tailscale addresses.");
  const shared = local.filter(ip => remote.some(other => isIP(ip) === isIP(other)));
  const bindAddress = shared.find(ip => isIP(ip) === 4) || shared[0] || "";
  if (!bindAddress) throw new Error("The two devices need a shared Tailscale address family.");
  return { device, bindAddress, addresses: remote, address: remote.find(ip => isIP(ip) === isIP(bindAddress)) };
}

// Read only SSH wire-format strings; comments and authorized_keys options never reach known_hosts.
export function hostPublicKey(line) {
  if (asString(line) === null || line.length > 8192 || /[\x00-\x1f\x7f]/.test(line)) throw new Error("Invalid SSH host public key.");
  const [type, encoded] = line.trim().split(/ +/);
  if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))$/.test(type) || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded ?? "")) {
    throw new Error("Invalid SSH host public key.");
  }
  const blob = Buffer.from(encoded, "base64");
  if (blob.toString("base64") !== encoded || blob.length > 6144) throw new Error("Invalid SSH host public key.");
  const fields = [];
  let offset = 0;
  while (offset < blob.length) {
    if (offset + 4 > blob.length || fields.length >= 3) throw new Error("Invalid SSH host public key.");
    const size = blob.readUInt32BE(offset); offset += 4;
    if (!size || offset + size > blob.length) throw new Error("Invalid SSH host public key.");
    fields.push(blob.subarray(offset, offset + size)); offset += size;
  }
  if (!fields[0]?.equals(Buffer.from(type))) throw new Error("Invalid SSH host public key.");
  if (type === "ssh-ed25519" && (fields.length !== 2 || fields[1].length !== 32)) throw new Error("Invalid SSH host public key.");
  if (type === "ssh-rsa" && (fields.length !== 3 || fields[1].length > 16 || fields[2].length < 128 || fields[2].length > 1025)) throw new Error("Invalid SSH host public key.");
  if (type.startsWith("ecdsa-") && (fields.length !== 3 || !fields[1].equals(Buffer.from(type.slice(11))) || fields[2].length !== ({ nistp256: 65, nistp384: 97, nistp521: 133 })[type.slice(11)] || fields[2][0] !== 4)) {
    throw new Error("Invalid SSH host public key.");
  }
  return `${type} ${encoded}`;
}

export function joinReceipt(body, expectedAccount, existingAccount) {
  const lines = body.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const [account, created, ...keys] = lines;
  if (account !== accountName(expectedAccount) || !["created", "existing"].includes(created) || (existingAccount && created !== "existing")) throw new Error("Invalid account receipt.");
  if (!keys.length || keys.length > 8) throw new Error("Expected 1 to 8 SSH host public keys.");
  return { account, created: created === "created", hostKeys: [...new Set(keys.map(hostPublicKey))] };
}
