import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const sourceRoot = new URL("../../desktop/src-tauri/vendor/tao-0.35.3/src/platform_impl/macos/", import.meta.url);

// These source guards run on Linux; AppKit lifetime and fullscreen still require the Mac drill.
for (const [file, superclass, stateType] of [
  ["view.rs", "NSView", "ViewState"],
  ["window_delegate.rs", "NSResponder", "WindowDelegateState"],
]) {
  const source = readFileSync(new URL(file, sourceRoot), "utf8");
  const dealloc = source.match(/extern "C" fn dealloc\([^]*?\n\}/)?.[0];

  test(`${file}: raw dealloc unconditionally finishes superclass teardown`, () => {
    assert.ok(dealloc, "dealloc must exist");
    const calls = dealloc.match(/msg_send!\[super\(this, class!\(\w+\)\), dealloc\]/g) ?? [];
    assert.deepEqual(calls, [`msg_send![super(this, class!(${superclass})), dealloc]`]);
    assert.match(dealloc, /let _: \(\) = msg_send!\[super\(this, class!\(\w+\)\), dealloc\];\s*\}\s*\}$/);
    assert.doesNotMatch(dealloc, /\breturn\b/, "a null state must still reach superclass dealloc");
  });

  test(`${file}: state is detached before releases can reenter callbacks`, () => {
    assert.ok(dealloc, "dealloc must exist");
    const clear = dealloc.indexOf('*ivar.load_ptr::<*mut c_void>(this) = ptr::null_mut()');
    const drop = dealloc.indexOf(`drop(Box::from_raw(state as *mut ${stateType}))`);
    assert.ok(clear >= 0 && drop > clear, "clear the ivar before freeing state and its retained objects");
    assert.match(dealloc, /if !state\.is_null\(\)/, "partial initialization must not drop a null Box");
    if (file === "view.rs") {
      assert.ok(clear < dealloc.indexOf("removeTrackingRect:"));
      assert.ok(clear < dealloc.indexOf("marked_text, release"));
    }
  });
}
