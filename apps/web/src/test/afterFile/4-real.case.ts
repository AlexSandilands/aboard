import { expect, it } from "vitest";
import { greet } from "./greeter";

it("gets the real module after a file that mocked it", () => {
  expect(greet()).toBe("real");
});
