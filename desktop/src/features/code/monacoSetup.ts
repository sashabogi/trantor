// The Monaco wiring, modeled on Orca's monaco-setup.ts contract, not their app-specific guards:
// LOCAL only, never CDN, workers wired via vite `?worker` + MonacoEnvironment.getWorker; TS/JS
// language services stay MUTED (tokenization only) since the editor can't resolve project
// imports; JSX needs Preserve or the worker raises TS17004. Theme: `trantor-v2` (monacoTheme.ts).
import * as monaco from "monaco-editor";
import { typescript as monacoTS } from "monaco-editor";
import "monaco-editor/min/vs/editor/editor.main.css";
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import cssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import tsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";
import { unifiedDiffTokenRules } from "./unifiedDiff";
import { syncV2MonacoTheme } from "./monacoTheme";

// SAFETY: MonacoEnvironment is monaco's documented global hook and globalThis carries no type
// for it; the value assigned is a monaco.Environment, so the assertion only names the one key.
(globalThis as { MonacoEnvironment?: monaco.Environment }).MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    switch (label) {
      case "json":
        return new jsonWorker();
      case "css":
      case "scss":
      case "less":
        return new cssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new htmlWorker();
      case "typescript":
      case "javascript":
        return new tsWorker();
      default:
        return new editorWorker();
    }
  },
};

const diagnosticsOptions = {
  noSemanticValidation: true,
  noSuggestionDiagnostics: true,
  noSyntaxValidation: true,
};
monacoTS.typescriptDefaults.setDiagnosticsOptions(diagnosticsOptions);
monacoTS.javascriptDefaults.setDiagnosticsOptions(diagnosticsOptions);

monaco.languages.register({ id: "diff", extensions: [".diff", ".patch"] });
monaco.languages.setMonarchTokensProvider("diff", {
  tokenizer: { root: unifiedDiffTokenRules },
});

monacoTS.typescriptDefaults.setCompilerOptions({
  ...monacoTS.typescriptDefaults.getCompilerOptions(),
  jsx: monacoTS.JsxEmit.Preserve,
});
monacoTS.javascriptDefaults.setCompilerOptions({
  ...monacoTS.javascriptDefaults.getCompilerOptions(),
  jsx: monacoTS.JsxEmit.Preserve,
});

// The editor palette and font come from the v2 tokens, re-read whenever the app theme changes.
syncV2MonacoTheme(monaco);
