import type { Dispatch } from "react";
import { Check } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { bytes, includedBytes, leftOutBytes, type WizardState, type WizardAction } from "./projectWizard";
export function Tick({ checked, label, onChange }: { checked: boolean; label: string; onChange: (checked: boolean) => void }) {
  return <span className="ck"><input type="checkbox" aria-label={label} checked={checked} onChange={e => onChange(e.target.checked)} /><Icon icon={Check} size={14} /></span>;
}
export function FolderStep({ state: s, dispatch, choose, inspect, open }: {
  state: WizardState; dispatch: Dispatch<WizardAction>; choose: () => void; inspect: () => void; open: (project: string) => void;
}) {
  const i = s.inspection;
  const folder = <div className="f"><label htmlFor="genesis-folder">Folder</label><div className="rw">
    <input id="genesis-folder" className={`in ${i?.project ? "bad-in" : ""}`} value={s.folder} onChange={e => dispatch({ type: "folder", value: e.target.value })} onBlur={inspect} />
    <button type="button" className="b" onClick={choose}>Choose…</button></div>
    {!i?.project && <span className="d">{s.path === "folder" ? "Your files stay where they are. Trantor only adds a short note to CLAUDE.md and a small .trantor folder."
      : s.path === "new" ? "Trantor makes this folder. It follows the name until you choose another one." : "The copy goes here."}</span>}</div>;
  const name = <div className="f"><label htmlFor="genesis-name">{s.path === "new" ? "Name" : "Name in Trantor"}</label>
    <input className="in" id="genesis-name" value={s.name} onChange={e => dispatch({ type: "name", value: e.target.value })} />
    {s.path === "folder" && <span className="d">Filled in from the folder. You can change it, the folder keeps its own name.</span>}</div>;
  return <>
    {s.path === "clone" && <div className="f"><label htmlFor="genesis-address">Address</label><input className="in" id="genesis-address" value={s.source} onChange={e => dispatch({ type: "source", value: e.target.value })} /><span className="d">Trantor only copies. It changes nothing at that address.</span></div>}
    {s.path !== "folder" && name}{folder}
    {s.inspecting && <p role="status" className="sm">Looking at your folder…</p>}
    {i?.project ? <div className="err" role="alert"><b>This folder is already in Trantor</b><p className="t2" style={{ marginTop: 4 }}>It is the project {i.project}. Nothing was changed. To give its agent something new to do, open it and write in Chat.</p>
      <div className="rw" style={{ marginTop: 12 }}><button type="button" className="b pri" onClick={() => open(i.project!)}>Open {i.project}</button><button type="button" className="b" onClick={choose}>Choose another folder…</button></div></div>
      : s.path === "folder" && name}
    {i?.nameTaken && !i.project && s.name === i.name && <p role="alert">The name {i.name} is already used by {i.nameTaken}. Choose another name.</p>}
    {i && (!i.exists || !i.isFolder) && <p role="alert">Choose a folder that exists on this Mac.</p>}
    {s.path === "new" && <p className="t2">It is a Git repository from the start, on this Mac only. Nothing goes online.</p>}
    {s.path === "folder" && i?.isFolder && !i.project && (i.git === "ready"
      ? <div className="rw"><span className="st s-ok"><Icon icon={Check} size={14} /></span><span className="t2">This folder is already in Git. Trantor keeps its history and its settings as they are.</span></div>
      : <><div className="f"><b>{i.git === "none" ? "This folder is not in Git yet" : "This folder has no saved version yet"}</b><span className="t2">{i.git === "none" ? "Trantor turns it into a Git repository on this Mac, so you can go back to an earlier version. Nothing goes online." : "Trantor saves the first version on this Mac, so you can go back to it. Nothing goes online."}</span></div>
        {i.big.length > 0 && <div className="f" style={{ gap: 8 }}><span>Leave these out of Git, they are big</span><div className="box" style={{ padding: "4px 14px" }}>{i.big.map(b => <label className="li" key={b.path}>
          <Tick label={`Leave out ${b.path}`} checked={b.patterns.every(p => s.leaveOut.includes(p))} onChange={checked => dispatch({ type: "leaveOut", patterns: b.patterns, checked })} />
          <span className="n">{b.path}{b.partial && <span className="sm" style={{ display: "block" }}>Only the big files. The scripts in it stay in Git.</span>}</span><span className="z">{bytes(b.bytes)}</span>
        </label>)}</div><span className="t2">{bytes(leftOutBytes(s))} is left out. The other {bytes(includedBytes(s))} goes in.</span><span className="sm">What you leave out stays in the folder and keeps working, but Git has no copy of it. If one of those files is lost or changed, Trantor cannot bring it back.</span></div>}
        {i.sensitive.length > 0 && <p className="sm">Left out, they look like keys or passwords: {i.sensitive.join(", ")}</p>}
        {i.incomplete && <p className="sm">The folder check reached its time limit. Sizes are at least this much.</p>}
      </>)}
  </>;
}
