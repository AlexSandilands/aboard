import { describe, expect, it, vi } from "vitest";
import { reserveTitleBar, STRIP_CSS } from "./titleBarStrip.ts";

const page = (makesRoom: () => Promise<unknown>) => ({
  executeJavaScript: vi.fn<() => Promise<unknown>>(makesRoom),
  insertCSS: vi.fn<() => Promise<string>>(async () => "key"),
});

describe("the strip for the traffic lights", () => {
  it("goes over a page that doesn't make room for them", async () => {
    const older = page(async () => false);
    await reserveTitleBar(older, "darwin");
    expect(older.insertCSS).toHaveBeenCalledExactlyOnceWith(STRIP_CSS);
  });

  it("stays off a page that does", async () => {
    const current = page(async () => true);
    await reserveTitleBar(current, "darwin");
    expect(current.insertCSS).not.toHaveBeenCalled();
  });

  it("stays off a page that is gone before it answers", async () => {
    const gone = page(() => Promise.reject(new Error("gone")));
    await reserveTitleBar(gone, "darwin");
    expect(gone.insertCSS).not.toHaveBeenCalled();
  });

  it.each(["linux", "win32"] as const)("isn't there on %s, whose controls are at the end", async (platform) => {
    const older = page(async () => false);
    await reserveTitleBar(older, platform);
    expect(older.executeJavaScript).not.toHaveBeenCalled();
    expect(older.insertCSS).not.toHaveBeenCalled();
  });
});
