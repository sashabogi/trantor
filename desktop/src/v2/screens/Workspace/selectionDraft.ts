// Selection sources hand off through Workspace's existing orchestrator draft action.
const selectionEvent = "trantor:selection-draft";
class SelectionDraftEvent extends Event {
  constructor(readonly project: string, readonly text: string) { super(selectionEvent); }
}
export function addSelectionToChat(project: string, text: string) {
  window.dispatchEvent(new SelectionDraftEvent(project, text));
}
export function watchSelectionDraft(project: string, add: (text: string) => void) {
  const receive = (event: Event) => {
    if (event instanceof SelectionDraftEvent && event.project === project) add(event.text);
  };
  window.addEventListener(selectionEvent, receive);
  return () => window.removeEventListener(selectionEvent, receive);
}
export function selectionContext(source: string, text: string) {
  const fence = "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(run => run.length + 1)));
  return `${source}\n${fence}\n${text}\n${fence}`;
}
