import { describe, expect, it, vi } from "vitest";
import { settleOnCancel } from "./settleOnCancel";

describe("settleOnCancel", () => {
  it("handles the rejection cancel() puts on finished, so unmount leaves no unhandled AbortError", async () => {
    const onUnhandled = vi.fn();
    process.on("unhandledRejection", onUnhandled);
    let reject: (reason: DOMException) => void = () => {};
    const finished = new Promise<void>((_, r) => { reject = r; });
    const motion = { finished, cancel: () => reject(new DOMException("The animation was canceled.", "AbortError")) };
    expect(settleOnCancel(motion)).toBe(motion);
    motion.cancel();
    await new Promise(r => setTimeout(r, 0));
    process.off("unhandledRejection", onUnhandled);
    expect(onUnhandled).not.toHaveBeenCalled();
  });

  it("tolerates an animation without finished", () => {
    const motion = { finished: undefined, cancel() {} };
    expect(settleOnCancel(motion)).toBe(motion);
  });
});
