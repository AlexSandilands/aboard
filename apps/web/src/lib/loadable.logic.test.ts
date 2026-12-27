import { describe, expect, it, vi } from "vitest";
import { loadable } from "./loadable.logic";

describe("loadable", () => {
  it("tries again after a failed load, and says nothing went wrong but that the script isn't there", async () => {
    const load = vi.fn<() => Promise<string>>();
    load.mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"));
    load.mockResolvedValue("page");
    const page = loadable(load);
    await page.load();
    expect(page.script).toBeNull();
    await page.load();
    expect(page.script).toBe("page");
  });

  it("loads once, for everyone who asks meanwhile and after", async () => {
    const load = vi.fn<() => Promise<string>>().mockResolvedValue("page");
    const page = loadable(load);
    await Promise.all([page.load(), page.load()]);
    expect(page.load()).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
