import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { buildSite, fillTemplate } from "./build-site.ts";

describe("fillTemplate", () => {
  it("fills placeholders, escaped for HTML", () => {
    expect(fillTemplate('<a title="{{title}}">', { title: 'Tom & "Jerry" <3' })).toBe(
      '<a title="Tom &amp; &quot;Jerry&quot; &lt;3">',
    );
  });

  it.each(["{{missing}}", "{{ name }}", "{{constructor}}", "{{}}"])("refuses %s, which has no value", (template) => {
    expect(() => fillTemplate(template, { name: "x" })).toThrow(/No value for/);
  });
});

describe("the built site", () => {
  let out: string;
  let page: string;

  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), "site-"));
    buildSite(out);
    page = readFileSync(join(out, "index.html"), "utf8");
  });
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("has no unfilled placeholder", () => {
    expect(page).not.toMatch(/\{\{|\}\}\s*</);
    expect(page).toContain(`<title>${pkg.displayName}</title>`);
  });

  it("answers an unknown address with its own page", () => {
    const notFound = readFileSync(join(out, "404.html"), "utf8");
    expect(notFound).not.toContain("{{");
    expect(notFound).toContain(`Go to ${pkg.displayName}`);
  });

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

  it.each([
    ["icon-48.png", 48],
    ["icon-96.png", 96],
    ["icon-192.png", 192],
    ["apple-touch-icon.png", 180],
  ])("draws %s square, %i px", (file, size) => {
    const png = readFileSync(join(out, file));
    // A PNG's width and height are the first two fields of its header chunk.
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
  });

  it("puts PNG images of 16, 32 and 48 px in favicon.ico", () => {
    const file = readFileSync(join(out, "favicon.ico"));
    const sizes = Array.from({ length: file.readUInt16LE(4) }, (_, index) => {
      const entry = 6 + 16 * index;
      const offset = file.readUInt32LE(entry + 12);
      const png = file.subarray(offset, offset + file.readUInt32LE(entry + 8));
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      expect(png.readUInt32BE(16)).toBe(file.readUInt8(entry));
      return file.readUInt8(entry);
    });
    expect(sizes).toEqual([16, 32, 48]);
  });
});
