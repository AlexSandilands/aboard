import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { buildSite } from "./build-site.ts";

describe("the built site", () => {
  let out: string;
  let page: string;

  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), "site-"));
    buildSite(out);
    page = readFileSync(join(out, "index.html"), "utf8");
  });
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("has every file it names", () => {
    const attributes = page.matchAll(/(?:href|src|srcset|content)="([^"]+)"/g);
    const named = [...attributes].flatMap(([, value]) => {
      const local = value!.startsWith(pkg.siteUrl) ? value!.slice(pkg.siteUrl.length) : value!;
      return local.startsWith("/") && local !== "/" ? [local] : [];
    });
    // Also the two a browser or a crawler asks for unnamed.
    expect([...named, "/favicon.ico", "/robots.txt"].filter((file) => !existsSync(join(out, file)))).toEqual([]);
    expect(named).toEqual(expect.arrayContaining(["/favicon.svg", "/icon-48.png", "/demo.avif", "/still.webp"]));
  });
});
