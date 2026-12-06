// One collapsible group of the source control sidebar (#14044): a GroupHeader and a body that sits in the
// column's one scroller, the open/closed choice remembered per section in localStorage.
// #14344: no inner scroller; groups that are history, not work, start folded. #14058: under the Files
// tree (contained) an open body scrolls inside itself.
import { useEffect, useId, useState, type ReactNode } from "react";
import { GroupHeader, type HeaderAction } from "../GroupHeader";
import { readScmSectionOpen, watchBranches, writeScmSectionOpen } from "./sectionState";

export type CollapsibleSectionProps = {
  /** persistence key suffix: trantor.v2.scm.<section> */
  section: string;
  title: string;
  count?: number;
  /** hover-only text actions in the header */
  actions?: HeaderAction[];
  /** a trailing control such as a menu button */
  menu?: ReactNode;
  /** the state before the operator chooses; folded groups pass false */
  defaultOpen?: boolean;
  /** #14058: under the Files tree an open body scrolls inside itself, so the headers below it stay on screen */
  contained?: boolean;
  children: ReactNode;
};

export function CollapsibleSection({ section, title, count, actions, menu, defaultOpen = true, contained = false, children }: CollapsibleSectionProps) {
  const [open, setOpen] = useState(() => readScmSectionOpen(section, defaultOpen));
  const id = useId();
  useEffect(() => {
    // #14630: the chat header's branch chip opens the Branches and seats group so the picked row shows.
    if (section !== "branches") return;
    return watchBranches(() => setOpen(true));
  }, [section]);
  const toggle = () => setOpen(o => {
    const next = !o;
    writeScmSectionOpen(section, next);
    return next;
  });
  return (
    <section aria-label={title} data-section={section} className="flex shrink-0 flex-col border-t border-[var(--v2-edge-soft)] first:border-t-0">
      <GroupHeader section={section} title={title} count={count} open={open} onToggle={toggle} actions={actions} menu={menu} controls={id} />
      {open && <div id={id} data-section-body={section} className={contained ? "flex max-h-[30vh] flex-col overflow-y-auto pb-1" : "flex flex-col pb-1"}>{children}</div>}
    </section>
  );
}
