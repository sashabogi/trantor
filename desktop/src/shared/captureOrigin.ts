import type { CaptureOrigin } from "./api/client";

export function recordingLabel(rows: CaptureOrigin[]) {
  const names = [...new Set(rows.map(row => row.recorded_by?.name || row.by).filter(Boolean))];
  if (!names.length) return "";
  const machines = new Set(rows.map(row => row.machine));
  const via = machines.size === 1 && rows[0].machine ? ` via ${rows[0].machine}` : "";
  const what = rows.length === 1 ? "this ticket" : `${rows.length} tickets`;
  return `${names.join(", ")} recorded ${what}${via}`;
}
