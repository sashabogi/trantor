import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export type SessionModel = { value: string; label: string };

export function useSessionModels(target: string | null, agent: string) {
  const [catalog, setCatalog] = useState<{ target: string; models: SessionModel[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setCatalog(null);
    setError(null);
    if (target && agent === "codex") {
      void invoke<SessionModel[]>("chat_models", { target })
        .then(models => { if (active) setCatalog({ target, models }); })
        .catch(reason => { if (active) setError(String(reason)); });
    }
    return () => { active = false; };
  }, [target, agent]);
  return {
    models: catalog?.target === target ? catalog.models : [],
    error,
    set: (model: string) => invoke<void>("chat_model_set", { target, model }),
  };
}
