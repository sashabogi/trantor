// The native page paints above all HTML, so anything the app opens over it has to hide it (#17626).
const MODAL = '[aria-modal="true"]';
const POPOVER = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

function shown(el: Element): boolean {
  return !el.closest("[hidden], [inert]") && el.checkVisibility?.() !== false;
}

/** True while a dialog is open anywhere, or a popover overlaps the page's place. */
export function pageCovered(region: HTMLElement): boolean {
  const outside = (el: Element) => !region.contains(el) && !el.contains(region) && shown(el);
  if ([...document.querySelectorAll(MODAL)].some(outside)) return true;
  const page = region.getBoundingClientRect();
  return [...document.querySelectorAll(POPOVER)].some(el => {
    if (!outside(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left < page.right && r.right > page.left && r.top < page.bottom && r.bottom > page.top;
  });
}
