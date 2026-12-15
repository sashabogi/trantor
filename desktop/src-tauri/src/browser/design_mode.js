(function () {
  const key = '__trantorDesignMode';
  if (window[key]) return JSON.stringify({ok: true});
  const state = {capture: null, stop};
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #638cff;background:rgba(99,140,255,.12);display:none;box-sizing:border-box';
  document.documentElement.appendChild(overlay);
  function target(event) { return event.composedPath().find(node => node instanceof Element && node !== overlay); }
  function hover(event) {
    const el = target(event);
    if (!el || state.capture) return;
    const r = el.getBoundingClientRect();
    Object.assign(overlay.style, {display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px'});
  }
  function source(el) {
    if (!/^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(location.hostname)) return null;
    function valid(value) {
      if (!value) return null;
      const file = value.fileName || value.file;
      const line = Number(value.lineNumber || value.line);
      return typeof file === 'string' && Number.isInteger(line) && line > 0 ? {file: file.slice(0, 2000), line} : null;
    }
    const data = valid({file: el.getAttribute('data-source-file') || el.getAttribute('data-file'), line: el.getAttribute('data-source-line') || el.getAttribute('data-line')});
    if (data) return data;
    const inspector = el.getAttribute('data-vite-dev-id') || el.getAttribute('data-v-inspector');
    const match = inspector && inspector.match(/^(.*?):(\d+)(?::\d+)?$/);
    if (match) return valid({file: match[1], line: match[2]});
    const direct = valid(el.__source);
    if (direct) return direct;
    const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    let fiber = fiberKey && el[fiberKey];
    for (let i = 0; fiber && i < 40; i++, fiber = fiber.return) {
      const found = valid(fiber._debugSource) || valid(fiber.memoizedProps && fiber.memoizedProps.__source);
      if (found) return found;
    }
    return null;
  }
  function block(event) { event.preventDefault(); event.stopImmediatePropagation(); }
  function click(event) {
    block(event);
    if (state.capture) return;
    const el = target(event);
    if (!el) return;
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x, h = Math.min(innerHeight, r.bottom) - y;
    if (w <= 0 || h <= 0) return;
    const css = {}, computed = getComputedStyle(el);
    const properties = 'box-sizing width height min-width max-width min-height max-height margin-top margin-right margin-bottom margin-left padding-top padding-right padding-bottom padding-left border-top border-right border-bottom border-left border-radius box-shadow color background-color background-image opacity font-family font-size font-weight font-style line-height letter-spacing text-align text-decoration display position top right bottom left overflow flex-direction flex-wrap flex-grow flex-shrink flex-basis align-items align-self justify-content gap grid-template-columns grid-template-rows transform';
    for (const property of properties.split(' ')) css[property] = computed.getPropertyValue(property);
    state.capture = {url: location.href, html: el.outerHTML.trim().slice(0, 16000), truncated: el.outerHTML.trim().length > 16000, css, source: source(el), rect: {x, y, w, h}};
    overlay.style.display = 'none';
  }
  function stop() {
    window.removeEventListener('pointermove', hover, true);
    window.removeEventListener('pointerdown', block, true);
    window.removeEventListener('mousedown', block, true);
    window.removeEventListener('click', click, true);
    overlay.remove();
    delete window[key];
  }
  window[key] = state;
  window.addEventListener('pointermove', hover, true);
  window.addEventListener('pointerdown', block, true);
  window.addEventListener('mousedown', block, true);
  window.addEventListener('click', click, true);
  return JSON.stringify({ok: true});
})()
