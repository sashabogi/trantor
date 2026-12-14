// Enumerate concrete aliases only; OpenSSH owns option precedence and HostName expansion.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve, isAbsolute, dirname, basename } from "node:path";
import { homedir } from "node:os";

function tokens(line) {
  return (line.match(/"[^"\n]*"|'[^'\n]*'|#[^\n]*|[^\s#]+/g) || []).filter(word => !word.startsWith("#")).map(word => word.replace(/^(["'])(.*)\1$/, "$2"));
}
function expand(pattern) {
  if (!/[?*]/.test(pattern)) return [pattern];
  const parent = dirname(pattern);
  const matcher = new RegExp(`^${basename(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return expand(parent).flatMap(dir => {
    try { return readdirSync(dir).filter(name => matcher.test(name)).sort().map(name => join(dir, name)); }
    catch { return []; }
  });
}
export function sshAliases(config = join(homedir(), ".ssh", "config")) {
  const aliases = new Set(), seen = new Set();
  const base = dirname(config);
  function read(file) {
    file = resolve(file);
    if (seen.has(file)) return;
    seen.add(file);
    let source;
    try { source = readFileSync(file, "utf8"); } catch { return; }
    for (const line of source.split("\n")) {
      const [key, ...values] = tokens(line.trim().replace(/^(\w+)\s*=\s*/, "$1 "));
      if (key?.toLowerCase() === "host") {
        for (const alias of values) if (/^[a-z0-9][a-z0-9.:-]*$/i.test(alias)) aliases.add(alias);
      }
      if (key?.toLowerCase() === "include") {
        for (let pattern of values) {
          if (pattern.startsWith("~/")) pattern = join(homedir(), pattern.slice(2));
          for (const included of expand(isAbsolute(pattern) ? pattern : join(base, pattern))) read(included);
        }
      }
    }
  }
  read(config);
  return [...aliases];
}
export function resolveSshConfig(host, run, config) {
  const raw = run("ssh", [...(config ? ["-F", config] : []), "-G", host]);
  const result = { alias: host, hostname: "", user: "", identityFiles: [] };
  for (const line of raw.split("\n")) {
    const [, key, value] = line.match(/^(\S+)\s+(.+)$/) || [];
    if (key === "hostname") result.hostname = value;
    if (key === "user") result.user = value;
    if (key === "identityfile") result.identityFiles.push(value);
  }
  return result;
}
export function sshConfigHosts(run, config) {
  return sshAliases(config).flatMap(alias => {
    try { const host = resolveSshConfig(alias, run, config); return host.hostname ? [host] : []; }
    catch { return []; } // A broken alias must not prevent tailnet discovery.
  });
}
export function matchingSshHost(hosts, addresses) {
  const normalize = value => value?.replace(/\.$/, "").toLowerCase();
  const targets = new Set(addresses.filter(Boolean).map(normalize));
  return hosts.find(host => targets.has(normalize(host.hostname)));
}
