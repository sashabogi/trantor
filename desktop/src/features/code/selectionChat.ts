import type { AskEditor } from "../../v2/screens/Code/askContext";
import { addSelectionToChat, selectionContext } from "../../v2/screens/Workspace/selectionDraft";

export function selectionChatAction(project: string, path: string, seat: string | null, enabled: () => boolean) {
  return {
    id: "trantor.addSelectionToChat", label: "Add to chat",
    precondition: "editorHasSelection && trantorSelectionToChat",
    contextMenuGroupId: "navigation", contextMenuOrder: 0.05,
    run(editor: AskEditor) {
      const selection = editor.getSelection();
      if (!enabled() || !selection) return;
      const text = editor.getModel()?.getValueInRange(selection);
      if (!text) return;
      const end = selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
        ? selection.endLineNumber - 1 : selection.endLineNumber;
      const range = end === selection.startLineNumber ? `${end}` : `${selection.startLineNumber}-${end}`;
      const body = end !== selection.endLineNumber ? text.replace(/\r?\n$/, "") : text;
      addSelectionToChat(project, selectionContext(`${path}:${range}${seat ? ` (seat ${seat})` : ""}`, body));
    },
  };
}
