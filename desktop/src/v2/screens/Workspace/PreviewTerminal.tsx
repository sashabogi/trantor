import { useMemo, type ComponentProps } from "react";
import { DEFAULT_TERMINAL_DEPS, TerminalPane, type TerminalDeps } from "../../../features/workspace/TerminalPane";
import { terminalBytes } from "../../../features/workspace/herdr";
import { observePreviewOutput, previewStore, type PreviewStore } from "./previewStore";

export function previewTerminalDeps(project: string, agent: string, deps: TerminalDeps, store: PreviewStore = previewStore): TerminalDeps {
  return {
    ...deps,
    surfaceFor: async (p, a, machine) => {
      const location = await deps.surfaceFor(p, a, machine);
      if (!location.surface) store.end(project, agent);
      return location;
    },
    termAttach: (target, onBytes, size, machine) => {
      const scan = observePreviewOutput(project, agent, machine ?? undefined, store);
      return deps.termAttach(target, bytes => {
        scan(terminalBytes(bytes));
        onBytes(bytes);
      }, size, machine);
    },
  };
}

export function PreviewTerminal({ deps = DEFAULT_TERMINAL_DEPS, ...props }: ComponentProps<typeof TerminalPane>) {
  const observed = useMemo(() => previewTerminalDeps(props.project, props.agent, deps), [props.project, props.agent, deps]);
  return <TerminalPane {...props} deps={observed} />;
}
