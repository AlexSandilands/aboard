import { expect, it } from "vitest";
import { seen } from "./seen.ts";

it("runs in another file", async () => {
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(seen("runs in another file")).toBe(false);
});
