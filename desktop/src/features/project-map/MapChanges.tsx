import { GitCommitHorizontal } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { FileRow } from "./MapFiles";
import { dayText } from "./MapPanel";
import { changeText, changeTitle, type MapIndex } from "./model";

/** "What changed": the last days in plain words; an open one marks its parts on the map and shows its commits. */
export function ChangePanel({ index, open, choose, openFile, openCommit }: {
  index: MapIndex; open: number | null; choose: (at: number | null) => void; openFile: (path: string) => void; openCommit: (sha: string) => void;
}) {
  const { recent } = index.map;
  return <aside className="pmap-panel" aria-label="What changed"><h2>What changed</h2>
    {recent.length ? <><p className="pmap-hint">{open === null ? "The marked parts were touched. Pick one change to see only its parts." : "Only the parts this change touched are marked."}</p>
      <ul>{recent.map((change, i) => <li key={`${change.at} ${change.title}`} className="pmap-change" data-open={i === open || undefined}>
        <button type="button" aria-expanded={i === open} onClick={() => choose(i === open ? null : i)}><span className="pmap-change-head"><strong>{changeTitle(change)}</strong><small>{dayText(change.at)}</small></span><span>{changeText(change)}</span></button>
        {i === open && <div className="pmap-change-more">
          {change.commits.map(sha => <button type="button" key={sha} className="pmap-commit" title="Show this commit" onClick={() => openCommit(sha)}><Icon icon={GitCommitHorizontal} size={14} />Commit <code>{sha.slice(0, 8)}</code></button>)}
          {change.files.map(path => <FileRow key={path} file={index.file.get(path) ?? { path, part: "", name: "", summary: "" }} open={openFile} />)}
        </div>}
      </li>)}</ul></>
      : <p className="pmap-none">Nothing changed in the days before this map was made.</p>}
  </aside>;
}
