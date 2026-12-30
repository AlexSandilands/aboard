import { describe, expect, it, vi } from "vitest";
import { windowScript } from "./windowScript.logic";

const offline = () => new TypeError("Failed to fetch dynamically imported module");
const loader = () => vi.fn<() => Promise<string>>();

describe("windowScript", () => {
  it("loads nothing until the window opens, then tells who shows it", async () => {
    const load = loader().mockResolvedValue("window");
    const script = windowScript(load);
    const listener = vi.fn<() => void>();
    script.subscribe(listener);
    expect(load).not.toHaveBeenCalled();
    await script.opened();
    expect(script.getState()).toEqual({ script: "window", failed: false, retrying: false });
    expect(listener).toHaveBeenCalled();
  });

  it("says a load failed, and has the window once Try again works", async () => {
    const load = loader().mockRejectedValueOnce(offline()).mockResolvedValue("window");
    const script = windowScript(load);
    await script.opened();
    expect(script.getState()).toEqual({ script: null, failed: true, retrying: false });
    const retried = script.retry();
    // The message stays while it loads, so the window doesn't go away under the pointer.
    expect(script.getState()).toEqual({ script: null, failed: true, retrying: true });
    await retried;
    expect(script.getState()).toEqual({ script: "window", failed: false, retrying: false });
  });

  it("can be tried again as often as it fails", async () => {
    const load = loader().mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline()).mockResolvedValue("window");
    const script = windowScript(load);
    await script.opened();
    await script.retry();
    expect(script.getState()).toEqual({ script: null, failed: true, retrying: false });
    await script.retry();
    expect(script.getState().script).toBe("window");
  });

  it("loads afresh when a window that failed is closed and opened again", async () => {
    const load = loader().mockRejectedValueOnce(offline()).mockResolvedValue("window");
    const script = windowScript(load);
    await script.opened();
    const reopened = script.opened();
    expect(script.getState().failed).toBe(false);
    await reopened;
    expect(script.getState().script).toBe("window");
  });

  it("doesn't load a window again that is there, nor twice at once", async () => {
    const load = loader().mockResolvedValue("window");
    const script = windowScript(load);
    await Promise.all([script.opened(), script.opened()]);
    const before = script.getState();
    await script.opened();
    expect(load).toHaveBeenCalledTimes(1);
    expect(script.getState()).toBe(before);
  });
});
