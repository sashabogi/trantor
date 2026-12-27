import { execFileSync } from "node:child_process";

// Only a successful, well-formed listing proves absence. Unavailable lists stay unknown.
export function herdrTracking(env = process.env) {
  function list(kind, key) {
    try {
      const out = execFileSync("herdr", [kind, "list"], {
        env, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
      });
      const start = out.search(/[\[{]/);
      if (start < 0) return null;
      const parsed = JSON.parse(out.slice(start));
      const items = Array.isArray(parsed) ? parsed : parsed?.[key] || parsed?.result?.[key];
      if (!Array.isArray(items)) return null;
      const ids = items.map(item => item?.[`${kind}_id`] || item?.id);
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: decode external CLI ids; malformed entries cannot prove absence.
      return ids.every(id => typeof id === "string" && id.length > 0) ? ids : null;
    } catch { return null; }
  }
  return { workspaces: list("workspace", "workspaces"), panes: list("pane", "panes") };
}

export function herdrTrackingAlive(row, tracking) {
  const ids = row.kind === "herdrws" ? tracking?.workspaces : tracking?.panes;
  return Array.isArray(ids) ? ids.includes(row.handle) : null;
}
