// The Changes view (#5809, RESEARCH-orca-renderer.md §2): the open file renders as a
// HEAD-vs-editor diff, no separate diff tab. HEAD is frozen, the editor is the live
// modified side sharing the same draft as the code view, so dirty tracking, save, and
// the conflict bar stay one truth across both views. Replaces the old read-only DiffView.
import { useEffect, useRef } from "react";
import * as monaco from "monaco-editor";
import "./monacoSetup";
import { V2_MONACO_THEME, v2MonacoFontOptions } from "./monacoTheme";

export function UnifiedDiffView({ value }: { value: string }) {
  const host = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const model = monaco.editor.createModel(value, "diff");
    const ed = monaco.editor.create(host.current, {
      model,
      theme: V2_MONACO_THEME,
      readOnly: true,
      automaticLayout: true,
      ...v2MonacoFontOptions(),
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      stickyScroll: { enabled: false },
      renderLineHighlight: "none",
      occurrencesHighlight: "off",
      quickSuggestions: false,
      suggestOnTriggerCharacters: false,
      lineNumbers: "off",
      glyphMargin: false,
      folding: false,
      padding: { top: 6, bottom: 6 },
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    });
    return () => {
      ed.dispose();
      model.dispose();
    };
  }, [value]);

  return <div ref={host} className="h-full min-h-0 overflow-hidden rounded-lg" />;
}
