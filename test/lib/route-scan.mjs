// Reads which routes the hub's code answers, from the way every handler names them: P === "/x", or a pattern on P.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

// The name of a job under a lease (hub/orchestrator-leases.mjs), not a route.
const NOT_ROUTES = new Set(["/verify"]);

export function hubSources() {
  const files = readdirSync(ROOT + "hub", { recursive: true }).filter(name => name.endsWith(".mjs") && name !== "access-table.mjs");
  return ["hub.mjs", ...files.map(name => "hub/" + name)].map(name => ({ name, text: readFileSync(ROOT + name, "utf8") }))
    .filter(source => /\bP\b/.test(source.text));
}

export const pattern = path => path.replace(/:\w+/g, ":x");

function pathsOf(expression) {
  let paths = [expression.replace(/\\\//g, "/").replace(/\(\[\^\/\]\+\)|\[\^\/\]\+/g, ":x")];
  const spread = (find, options) => { paths = paths.flatMap(path => {
    const found = find.exec(path);
    return found ? options(found).map(option => path.replace(found[0], () => option)) : [path];
  }); };
  spread(/\(\?:((?:[^()]|\([^()]*\))*)\)\?/, found => ["", found[1]]);
  spread(/\((?:\?:)?([^()]*\|[^()]*)\)/, found => found[1].split("|"));
  return paths;
}

/// [{ path, method, where }]; method is "" when the line does not say which one it answers.
export function routesIn({ name, text }) {
  return text.split("\n").flatMap((line, at) => {
    const methods = [...line.matchAll(/method [!=]== ["'](\w+)["']/g)].map(m => m[1]);
    const method = methods.length === 1 ? methods[0] : "";
    const literal = [...line.matchAll(/(?<!(?:starts|ends)With\()(["'])(\/(?:[a-z_][\w/-]*)?)\1/g)].map(m => m[2]).filter(path => !NOT_ROUTES.has(path));
    const patterns = [...line.matchAll(/\/\^(\\\/.*?)\$\//g)].flatMap(m => pathsOf(m[1]));
    return [...literal, ...patterns].map(path => ({ path, method, where: name + ":" + (at + 1) }));
  });
}
