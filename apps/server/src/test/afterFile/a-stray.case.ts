import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { seen } from "./seen.ts";

it("makes a repository", () => {
  expect(seen("makes a repository")).toBe(false);
  mkdirSync(join(tmpdir(), ".git"));
});

it("runs after it in the same file", async () => {
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(seen("runs after it in the same file")).toBe(false);
});
