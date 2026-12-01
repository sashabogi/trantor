// Included inside scripts::wrap; a contains the socket request's validated input.
var el = a.selector !== null && a.selector !== undefined
  ? document.querySelector(a.selector) : document.activeElement;
if (!el) {
  return JSON.stringify({ok:false,error:'not_found',message:'no element matches the input target'});
}
if (a.op === 'app_type') {
  var proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
    : el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
  if (!proto || el.disabled || el.readOnly) {
    return JSON.stringify({ok:false,error:'bad_request',message:'target must be an editable input or textarea'});
  }
  var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  el.focus();
  setter.call(el, a.value);
  el.dispatchEvent(new Event('input', {bubbles:true,composed:true}));
  el.dispatchEvent(new Event('change', {bubbles:true,composed:true}));
  return JSON.stringify({ok:true});
}
var parts = a.value.split('+');
var token = parts.pop();
var init = {bubbles:true,cancelable:true,composed:true,metaKey:false,ctrlKey:false,altKey:false,shiftKey:false};
for (var modifier of parts) {
  switch (modifier.toLowerCase()) {
    case 'mod':
      init[/Mac|iPhone|iPad/.test(navigator.platform) ? 'metaKey' : 'ctrlKey'] = true;
      break;
    case 'meta': case 'cmd': case 'command': init.metaKey = true; break;
    case 'ctrl': case 'control': init.ctrlKey = true; break;
    case 'alt': case 'option': init.altKey = true; break;
    case 'shift': init.shiftKey = true; break;
    default: return JSON.stringify({ok:false,error:'bad_request',message:'unknown key modifier: '+modifier});
  }
}
var named = {enter:'Enter',esc:'Escape',escape:'Escape',tab:'Tab',space:' ',backspace:'Backspace',delete:'Delete',arrowup:'ArrowUp',arrowdown:'ArrowDown',arrowleft:'ArrowLeft',arrowright:'ArrowRight',home:'Home',end:'End',pageup:'PageUp',pagedown:'PageDown'};
var lower = token.toLowerCase();
if (Object.prototype.hasOwnProperty.call(named, lower)) {
  init.key = named[lower];
  init.code = lower === 'space' ? 'Space' : init.key;
} else if (/^[a-z]$/i.test(token)) {
  init.key = init.shiftKey ? token.toUpperCase() : lower;
  init.code = 'Key'+token.toUpperCase();
} else if (/^[0-9]$/.test(token)) {
  init.key = token;
  init.code = 'Digit'+token;
} else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(token)) {
  init.key = token.toUpperCase();
  init.code = init.key;
} else {
  return JSON.stringify({ok:false,error:'bad_request',message:'unsupported key: '+token});
}
el.dispatchEvent(new KeyboardEvent('keydown', init));
el.dispatchEvent(new KeyboardEvent('keyup', init));
return JSON.stringify({ok:true,key:init.key,code:init.code});
