import { useEffect, useRef, useState } from "react";

/** A control timeout describes one attempt, not the health of an active conversation. */
export function useControlError(target: string | null, working: boolean, activity: string) {
  const observed = useRef({ target, working, activity, version: 0 });
  if (observed.current.target !== target || observed.current.working !== working || observed.current.activity !== activity) {
    observed.current = { target, working, activity, version: observed.current.version + 1 };
  }
  const version = observed.current.version;
  const [failure, setFailure] = useState<{ target: string | null; version: number; message: string } | null>(null);
  const timeout = failure?.message.includes("Codex control timed out");
  const expired = failure && (failure.target !== target || (timeout && (working || failure.version !== version)));
  useEffect(() => { if (expired) setFailure(null); }, [expired]);
  return [expired ? null : failure?.message ?? null, (message: string | null) => {
    setFailure(message === null ? null : { target, version, message });
  }] as const;
}
