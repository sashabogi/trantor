import type { Dispatch } from "react";
import { FileText, Plus, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { attachmentLabel, bytes, type WizardState, type WizardAction } from "./projectWizard";
import { Tick } from "./FolderStep";
export function MessageStep({ state: s, dispatch, choose }: { state: WizardState; dispatch: Dispatch<WizardAction>; choose: () => void }) {
  const suggested = s.path === "folder" ? s.inspection?.files ?? [] : [];
  return <>
    <div className="f"><label htmlFor="genesis-message">What should the agent do first?</label>
      <textarea className="in" id="genesis-message" rows={6} value={s.message} onChange={e => dispatch({ type: "message", value: e.target.value })} placeholder="For example: Read the handoff and tell me what is still missing." />
      {!s.message && <span className="d">You can leave it empty. The agent then waits for you in Chat.</span>}</div>
    <div className="f" style={{ gap: 8 }}>
      {(s.files.length > 0 || suggested.length > 0) && <span className="sm">{s.files.length ? "Goes along with your message" : "Found in this folder. Click one to send it along."}</span>}
      <div className="rw wrap">{s.files.map(path => <span className="chip on" key={path}><Icon icon={FileText} size={14} />{attachmentLabel(s.folder, path)}
        {suggested.find(f => `${s.folder}/${f.path}` === path) && <span className="sm">{bytes(suggested.find(f => `${s.folder}/${f.path}` === path)!.bytes)}</span>}
        <button type="button" className="x" aria-label={`Remove ${attachmentLabel(s.folder, path)}`} onClick={() => dispatch({ type: "file", path })}><Icon icon={X} size={12} /></button></span>)}
        {suggested.filter(f => !s.files.includes(`${s.folder}/${f.path}`)).map(f => <button type="button" className="chip" key={f.path} onClick={() => dispatch({ type: "file", path: `${s.folder}/${f.path}` })}><Icon icon={Plus} size={14} />{f.path}</button>)}
        <span className="sp1" /><button type="button" className="b" onClick={choose}>Choose a file…</button></div>
      {!s.files.length && <span className="sm">You can also drop a file on this window.</span>}
    </div>
    <label className="rw" style={{ alignItems: "flex-start", gap: 10 }}><Tick label="Have the crew review this first" checked={s.review} onChange={value => dispatch({ type: "review", value })} /><span>Have the crew review this first<span className="sm" style={{ display: "block", marginTop: 2 }}>Several agents read it before any work starts and give you one shared opinion. It is also saved in the project as docs/PRD.md.</span></span></label>
    {s.review && !s.message.trim() && !s.files.length && <p role="alert" className="sm">Add a message or a file for the crew to review.</p>}
  </>;
}
