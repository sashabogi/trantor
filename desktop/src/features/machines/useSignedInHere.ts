// Which agents are signed in on this Mac, read once from the provider status the Accounts page uses.
import { useEffect, useState } from "react";
import { providerAccountsApi, type ProviderAccountsApi } from "../settings/providers/providerStatus";

const AGENTS = [["claude", "Claude"], ["codex", "Codex"], ["kimi", "Kimi"], ["zai", "GLM"], ["agy", "Gemini"]] as const;

/** null until it answers, and when it can't. */
export function useSignedInHere(api: Pick<ProviderAccountsApi, "status"> = providerAccountsApi): string[] | null {
  const [names, setNames] = useState<string[] | null>(null);
  useEffect(() => {
    let alive = true;
    void api.status().then(result => {
      if (alive && result.available) setNames(AGENTS.filter(([id]) => result.providers.some(row => row.provider === id && row.state === "connected")).map(([, name]) => name));
    }).catch(() => {});
    return () => { alive = false; };
  }, [api]);
  return names;
}
