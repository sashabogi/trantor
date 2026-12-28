import { ChevronRight, Folder, GitBranch, Sparkles } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { StartPath } from "./projectWizard";
export function QuestionStep({ choose }: { choose: (path: StartPath) => void }) {
  return <div className="choice-list">{([
    ["new", Sparkles, "A new idea", "Trantor makes an empty project and you tell the agent what to build."],
    ["folder", Folder, "A folder on this Mac", "You already have files. Trantor uses them where they are. You can also drop the folder here."],
    ["clone", GitBranch, "A Git address", "The project is on GitHub or another server. Trantor copies it to this Mac."],
  ] as const).map(([path, icon, title, description]) => <button type="button" className="choice" key={path} onClick={() => choose(path)}>
    <span className="tile"><Icon icon={icon} size={20} /></span><span className="sp1"><b>{title}</b><span className="d">{description}</span></span><Icon icon={ChevronRight} size={16} />
  </button>)}</div>;
}
