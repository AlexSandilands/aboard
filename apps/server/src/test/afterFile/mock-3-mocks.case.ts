import { expect, it, vi } from "vitest";
import { greet } from "./greeter.ts";
import { seen } from "./seen.ts";

vi.hoisted(() => vi.resetModules());
vi.mock("./greeting.ts", () => ({ greeting: () => "mocked" }));

it("gets its mock", () => {
  seen("gets its mock");
  expect(greet()).toBe("mocked");
});
