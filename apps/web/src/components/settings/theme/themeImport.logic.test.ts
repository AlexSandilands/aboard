import { describe, expect, it } from "vitest";
import { highlightJson } from "./themeImport.logic";

describe("highlightJson", () => {
  it("escapes markup in values", () => {
    const html = highlightJson('{"name": "<img src=x onerror=alert(1)>"}');
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});
