import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileText } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { counted, NO_SUMMARY, type MapFile } from "./model";

const PAGE = 60;
export function FileRow({ file, changed = false, open }: { file: MapFile; changed?: boolean; open: (path: string) => void }) {
  return <button type="button" className="pmap-file" title={`Open ${file.path}`} onClick={() => open(file.path)}>
    <Icon icon={FileText} size={16} />
    <span><strong>{file.name || file.path.split("/").pop()}</strong>{changed && <small className="pmap-changed">changed</small>}
      {/* A file that is gone from the map has no part, and nothing is still to come for it. */}
      {file.summary ? <span>{file.summary}</span> : file.part && <small>{NO_SUMMARY}</small>}<code>{file.path}</code></span>
  </button>;
}
/** Files under their plain names; the path stays, small, for who needs it. Beside inner parts they wait behind one row. */
export function MapFiles({ files, folded, changed, open }: { files: MapFile[]; folded: boolean; changed: ReadonlySet<string>; open: (path: string) => void }) {
  const [shown, setShown] = useState(PAGE), [unfolded, setUnfolded] = useState(!folded), left = files.length - shown;
  const section = useRef<HTMLElement>(null);
  // The list opens below the map: it comes into sight, or the click would seem to do nothing.
  useEffect(() => { if (folded && unfolded) section.current?.scrollIntoView?.({ block: "start" }); }, [folded, unfolded]);
  const list = unfolded && <>
    <ul>{files.slice(0, shown).map(f => <li key={f.path}><FileRow file={f} changed={changed.has(f.path)} open={open} /></li>)}</ul>
    {left > 0 && <button type="button" className="pmap-more" onClick={() => setShown(n => n + PAGE * 4)}>Show {counted(Math.min(left, PAGE * 4), "more file", "more files")}</button>}</>;
  return <section ref={section} className="pmap-files" data-folded={!unfolded || undefined} aria-label="Files">
    {folded ? <button type="button" className="pmap-fold" aria-expanded={unfolded} onClick={() => setUnfolded(on => !on)}><Icon icon={unfolded ? ChevronDown : ChevronRight} size={14} />{counted(files.length, "more file")} directly in this part</button>
      : <h3>Files<span>{files.length}</span></h3>}
    {list}
  </section>;
}
