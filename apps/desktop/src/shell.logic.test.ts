import { BRAND } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { allowSubFrameNavigation, decideNavigation, decideRedirect, isOwnHealth } from "./shell.logic.ts";

describe("isOwnHealth", () => {
  it("accepts only our brand id, in the role asked for", () => {
    expect(isOwnHealth({ ok: true, id: BRAND.id, version: "1.0.0", role: "cortex" }, "cortex")).toBe(true);
    expect(isOwnHealth({ ok: true, id: BRAND.id, version: "1.0.0", role: "runner" }, "cortex")).toBe(false);
    expect(isOwnHealth({ ok: true, id: "something-else", version: "1.0.0", role: "cortex" }, "cortex")).toBe(false);
    // Older servers answered `{ ok: true }` without an id.
    expect(isOwnHealth({ ok: true }, "cortex")).toBe(false);
    expect(isOwnHealth("<html>", "cortex")).toBe(false);
  });
});

describe("decideNavigation", () => {
  const board = "http://127.0.0.1:4317";

  it("sends other sites and T3 Code deep links to the OS", () => {
    expect(decideNavigation("https://github.com/o/r/pull/1", board)).toBe("external");
    expect(decideNavigation("http://localhost:4317/", board)).toBe("external");
    expect(decideNavigation("t3code://threads/env/thread", board)).toBe("external");
  });

  it("blocks unsafe schemes and garbage", () => {
    expect(decideNavigation("file:///C:/Windows/system32/calc.exe", board)).toBe("block");
    expect(decideNavigation("javascript:alert(1)", board)).toBe("block");
    expect(decideNavigation("not a url", board)).toBe("block");
  });
});

describe("allowSubFrameNavigation", () => {
  it("lets a frame load its srcdoc or a blank page and nothing else", () => {
    expect(allowSubFrameNavigation("about:srcdoc")).toBe(true);
    expect(allowSubFrameNavigation("about:blank")).toBe(true);
    // Not even the board: a sandboxed piece has no business loading it, or anything that sheds its CSP.
    expect(allowSubFrameNavigation("http://127.0.0.1:4317/")).toBe(false);
    expect(allowSubFrameNavigation("https://example.com/?leak=1")).toBe(false);
    expect(allowSubFrameNavigation("data:text/html,<script>fetch('//x')</script>")).toBe(false);
    expect(allowSubFrameNavigation("javascript:alert(1)")).toBe(false);
    expect(allowSubFrameNavigation("about:srcdoc#x")).toBe(false);
  });
});

describe("decideRedirect", () => {
  const cortex = "https://cortex.example.com";

  it("holds a redirect of the window to the board's own rule", () => {
    expect(decideRedirect("https://cortex.example.com/?board=abc", true, cortex)).toBe("allow");
    // A board on another computer sending the window to another site, or back to a page on this computer.
    expect(decideRedirect("https://evil.example/", true, cortex)).toBe("external");
    expect(decideRedirect("http://127.0.0.1:4317/", true, cortex)).toBe("external");
    expect(decideRedirect("file:///etc/passwd", true, cortex)).toBe("block");
  });

  it("keeps a redirected sub-frame on its srcdoc or a blank page", () => {
    expect(decideRedirect("about:blank", false, cortex)).toBe("allow");
    // Never opened outside either: the frame is an agent's art.
    expect(decideRedirect("https://cortex.example.com/", false, cortex)).toBe("block");
    expect(decideRedirect("https://example.com/", false, cortex)).toBe("block");
  });
});
