import { expect, it } from "vitest";
import { greet } from "./greeter.ts";
import { seen } from "./seen.ts";

it("follows a skipped file that mocks", () => {
  seen("follows a skipped file that mocks");
  expect(greet()).toBe("real");
});
