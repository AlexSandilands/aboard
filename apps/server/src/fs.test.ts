import { BRAND } from "@repo/contracts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { browseDirectory } from "./fs.ts";

const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-fs-`));
for (const name of ["beta", "Alpha", ".hidden", "gamma"]) mkdirSync(join(root, name));
writeFileSync(join(root, "file.txt"), "x");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("fs browse", () => {
  it.runIf(process.platform === "win32")("finds at least one drive on a Windows host", () => {
    expect(browseDirectory("/", "win32").entries.length).toBeGreaterThan(0);
  });
});
