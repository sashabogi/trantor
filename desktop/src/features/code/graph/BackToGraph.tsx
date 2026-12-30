import { ArrowLeft } from "lucide-react";
import { Icon } from "../../../v2/ui/Icon";
// The way back from a file opened off the graph (#11603): a small chip in the Code view's header.
// It shows only while the open file IS the one the graph opened, so a file picked from the tree
// never carries it. The same for a commit, and for the chat after a question (#19047).
import { isGraphPlace, type GraphOrigin, type GraphPlace } from "./graphOrigin";

export function BackToGraph({ origin, project, at, onBack }: {
  origin: GraphOrigin | null;
  project: string;
  at: GraphPlace;
  onBack: () => void;
}) {
  if (!origin || origin.project !== project || !isGraphPlace(origin, at)) return null;
  return (
    <button
      type="button"
      onClick={onBack}
      title="Back to the graph, as you left it (Cmd+[)"
      className="tr-chip hover:text-tr-text"
      data-testid="back-to-graph"
    >
      <Icon icon={ArrowLeft} size={14} /> back to graph
    </button>
  );
}
