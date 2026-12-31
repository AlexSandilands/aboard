import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND } from "@repo/contracts";
import pkg from "../../../package.json" with { type: "json" };
import { afterEach, describe, expect, it } from "vitest";
import { bundleServer } from "./bundleServer.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the server's bundle", () => {
  it("is ASCII throughout, so that the running server holds it at one byte a character", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), `${BRAND.id}-bundle-`)), "dist");
    dirs.push(join(dir, ".."));
    await bundleServer({ server: fileURLToPath(new URL("../src/main.ts", import.meta.url)) }, dir);
    const code = readFileSync(join(dir, "server.mjs"), "utf8");
    // Write what this finds as an escape (`…`) in the regular expression or `String.raw` text it is in.
    const wide = [...code.matchAll(/[^\n]{0,60}[^\p{ASCII}][^\n]{0,20}/gu)].map(([around]) => around);
    expect(wide).toEqual([]);
    // Of the root package.json it has what names the product, not who wrote it.
    expect(code).toContain(pkg.repository.url);
    expect(code).not.toContain(pkg.author);
    expect(existsSync(join(dir, "server.mjs.LEGAL.txt"))).toBe(true);
    expect(existsSync(join(dir, "migrations"))).toBe(true);
  }, 60_000);
});
