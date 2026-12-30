import { expect, it, vi } from "vitest";
import { greet } from "./greeter";

// It starts from a clean slate, as every file that mocks does. Its test is skipped, so no hook of this file runs, but its
// imports did, with the mock.
vi.hoisted(() => vi.resetModules());
vi.mock("./greeting", () => ({ greeting: () => "mocked" }));

// oxlint-disable-next-line vitest/no-disabled-tests -- the case is a file whose tests are all skipped
it.skip("is skipped", () => {
  expect(greet()).toBe("mocked");
});
