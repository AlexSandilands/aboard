import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

it("loads modules with a window", async () => {
  vi.stubGlobal("window", {});
  await import("@tanstack/react-query");
  expect((await import("./greeter")).hasWindow).toBe(true);
});
