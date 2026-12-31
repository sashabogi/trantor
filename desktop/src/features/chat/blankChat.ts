// #19157: a chat that shows nothing while its session goes on. One trace line says which kind of nothing it was.

type Box = { top: number; bottom: number; height: number };
const meets = (view: Box, box: Box) => box.height > 0 && box.bottom > view.top && box.top < view.bottom;

/** The numbers of a message list that holds messages and shows none, or null when it is hidden or shows something.
 *  Newest first: at the end of a long chat the first look already answers. */
export function blankList(scroller: HTMLElement, turns: number): string | null {
  if (!turns || !scroller.clientHeight) return null;
  const rows = scroller.querySelector('[data-testid="transcript"]')?.firstElementChild?.children;
  const view = scroller.getBoundingClientRect();
  const count = rows?.length ?? 0;
  let first = -1, last = -1;
  for (let i = count - 1; i >= 0; i--) {
    const box = rows?.[i]?.getBoundingClientRect();
    if (!box) continue;
    if (meets(view, box)) return null;
    // The rows around the gap: the last one above the view, the first one below it.
    if (box.height > 0 && box.top >= view.bottom) last = i;
    if (box.height > 0 && box.bottom <= view.top) { first = i; break; }
  }
  // A question under the messages can fill the whole view.
  for (const part of scroller.querySelectorAll("[data-chat-cards], [data-switch-transcript]")) {
    if (meets(view, part.getBoundingClientRect())) return null;
  }
  return `turns=${turns} items=${count} between=${first}..${last} height=${scroller.clientHeight} top=${Math.round(scroller.scrollTop)} scrollHeight=${scroller.scrollHeight}`;
}
