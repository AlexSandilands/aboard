import { expect, it, vi } from "vitest";
import { greet } from "./greeter.ts";

// Every test here is skipped, so no hook of this file runs, but its imports did, with the mock.
vi.mock("./greeting.ts", () => ({ greeting: () => "mocked" }));

// oxlint-disable-next-line vitest/no-disabled-tests -- the case is a file whose tests are all skipped
it.skip("is skipped", () => {
  expect(greet()).toBe("mocked");
});
