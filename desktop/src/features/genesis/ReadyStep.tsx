import type { Dispatch } from "react";
import { whatHappens, type WizardState, type WizardAction } from "./projectWizard";
export function ReadyStep({ state: s, dispatch }: { state: WizardState; dispatch: Dispatch<WizardAction> }) {
  return <><fieldset className="f" style={{ gap: 8 }}><legend>How should its agents work?</legend>
    {([
      ["ask", "Ask before acting", "The agents ask you before they run a command, edit a file or install anything. You approve each step in Chat, or allow a kind of step for the rest of the session."],
      ["bypass", "Act without asking", "The agents run commands, edit files and use the network on their own, as you. Faster for projects you trust. A bad repository or a hidden instruction in a page can act on this Mac without stopping."],
    ] as const).map(([value, title, text]) => <label className={`opt ${s.permissions === value ? "on" : ""}`} key={value}>
      <input type="radio" name="permissions" value={value} checked={s.permissions === value} onChange={() => dispatch({ type: "permissions", value })} />
      <span><b>{title}</b>{value === "ask" && <> <span className="sm">Recommended</span></>}<span className="d">{text}</span></span></label>)}
    <span className="sm">You can change this any time in the project’s settings.</span></fieldset>
    <div className="last"><h3>What happens now</h3><p>{whatHappens(s)}</p></div></>;
}
