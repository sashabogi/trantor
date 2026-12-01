// #14629: clicks the app's own UI by accessible name or CSS selector (from scripts::wrap; a is
// the validated request). Candidates are named controls only — never the container whose
// innerText contains the name: that is how "README.md" clicked the whole Files column. The name
// is aria-label, else trimmed text: exact, then a unique prefix, else an error naming candidates.
var el = null, clicked = null;
function vis(e) {
  var r = e.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) { return false; }
  var s = getComputedStyle(e);
  return s.visibility !== 'hidden' && s.display !== 'none';
}
function accName(e) {
  var v = e.getAttribute('aria-label');
  if (v === null || v === '') { v = e.innerText || e.textContent || ''; }
  return (v || '').replace(/\s+/g, ' ').trim();
}
function roleOf(e) {
  var r = e.getAttribute('role');
  if (r) { return r; }
  var t = e.tagName.toLowerCase();
  if (t === 'a') { return 'link'; }
  if (t === 'button' || t === 'summary') { return 'button'; }
  if (t === 'select') { return 'combobox'; }
  if (t === 'textarea') { return 'textbox'; }
  if (t === 'input') { return 'input'; }
  return t;
}
function candidates(list) {
  return list.slice(0, 8).map(function (e) { return roleOf(e) + ' "' + accName(e).slice(0, 40) + '"'; }).join(', ');
}
if (a.name) {
  var want = String(a.name).replace(/\s+/g, ' ').trim().toLowerCase();
  var SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=treeitem],[role=menuitem],[role=option],[role=switch],[role=checkbox],[role=radio]';
  var exact = [], prefix = [];
  var els = document.querySelectorAll(SEL);
  for (var i = 0; i < els.length; i++) {
    var e = els[i];
    if (!vis(e)) { continue; }
    var name = accName(e).toLowerCase();
    if (!name) { continue; }
    if (name === want) { exact.push(e); }
    else if (name.indexOf(want) === 0) { prefix.push(e); }
  }
  if (exact.length === 1) { el = exact[0]; }
  else if (exact.length === 0 && prefix.length === 1) { el = prefix[0]; }
  if (!el) {
    var ties = exact.length ? exact : prefix;
    var why = ties.length
      ? '"' + String(a.name) + '" matches ' + ties.length + ' elements in this window: ' + candidates(ties)
      : 'no element is named "' + String(a.name) + '" in this window';
    return JSON.stringify({ ok: false, error: ties.length ? 'ambiguous' : 'not_found', message: why });
  }
  clicked = accName(el);
} else if (a.selector) {
  el = document.querySelector(a.selector);
  if (!el) {
    return JSON.stringify({ ok: false, error: 'not_found', message: 'no element matches ' + String(a.selector) + ' in this window' });
  }
  clicked = accName(el);
} else {
  return JSON.stringify({ ok: false, error: 'not_found', message: 'give a name or a selector' });
}
if (el.scrollIntoView) { el.scrollIntoView({ block: 'center', inline: 'center' }); }
var r = el.getBoundingClientRect();
var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
function fire(type, C, down) {
  el.dispatchEvent(new C(type, { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: down ? 1 : 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
}
fire('pointerdown', window.PointerEvent || MouseEvent, true);
fire('mousedown', MouseEvent, true);
if (el.focus) { el.focus(); }
fire('pointerup', window.PointerEvent || MouseEvent, false);
fire('mouseup', MouseEvent, false);
fire('click', MouseEvent, false);
return JSON.stringify({ ok: true, name: clicked });
