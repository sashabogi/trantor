import { signedPost } from "../hooks/lib/api.mjs";

export async function publishBalanceSnapshot(snapshot, { post = signedPost, required = false } = {}) {
  const failures = [];
  let accepted = false;
  for (const target of ["/balances", "http://127.0.0.1:4477/balances"]) {
    try {
      const result = await post(target, snapshot, { timeoutMs: 2500 });
      if (result?.ok) { accepted = true; continue; }
      failures.push(`${target}: hub ${result?.status ?? 0}`);
    } catch (error) {
      failures.push(`${target}: ${error.message}`);
    }
  }
  if (required && !accepted) throw new Error(`snapshot was not accepted by either hub (${failures.join("; ")})`);
  return accepted;
}
