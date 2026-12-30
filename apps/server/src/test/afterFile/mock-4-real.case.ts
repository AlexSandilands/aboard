import { expect, it } from "vitest";
import { greet } from "./greeter.ts";
import { seen } from "./seen.ts";

it("follows a file that mocks", () => {
  seen("follows a file that mocks");
  expect(greet()).toBe("real");
});
