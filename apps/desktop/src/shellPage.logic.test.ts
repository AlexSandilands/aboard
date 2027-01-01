import { LOGO_SVG } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { SHELL_ACTION_ORIGIN, shellPageUrl, type ShellPage } from "./shellPage.logic.ts";

const cortexUrl = "https://cortex.example.com";
const html = (page: ShellPage) => decodeURIComponent(shellPageUrl(page, "Aboard").split(",")[1]!);

describe("the app's own pages", () => {
  it("run no script, and keep what a server said from being markup", () => {
    const page = html({ kind: "unreachable", cortexUrl, error: "<script>alert(1)</script>", canChoose: true });
    expect(page).not.toContain("<script>");
    expect(page).toContain("&#60;script&#62;");
  });
});

// code-web-gemini R5: the first run doesn't name Cortex, so the pages after it don't either, and say each thing once.
describe("every page", () => {
  const pages: ShellPage[] = [
    { kind: "unreachable", cortexUrl, error: null, canChoose: true },
    { kind: "cortex-address", address: "", error: null, checking: false },
    { kind: "cortex-starting" },
    { kind: "cortex-stopped", error: null, canRestart: true, canChoose: true },
    { kind: "old-boards-export", status: "written", file: "/tmp/b.boards", lines: "" },
    ...(["idle", "waiting", "cancelled", "expired", "failed", "signed-out"] as const).map((status): ShellPage => ({
      kind: "sign-in",
      cortexUrl,
      status,
      error: null,
      canChoose: true,
    })),
  ];

  it("has the mark, the product's name and a policy that lets it run and load nothing", () => {
    const firstRun: ShellPage = { kind: "first-run", oldBoard: "/home/u/.board", platform: "linux" };
    for (const page of [...pages, firstRun]) {
      const text = html(page);
      expect(text).toContain(
        `content="default-src 'none'; style-src 'unsafe-inline'; form-action ${SHELL_ACTION_ORIGIN}"`,
      );
      expect(text).toContain(`<div class="brand"><span aria-hidden="true">${LOGO_SVG}</span><span>Aboard</span></div>`);
      expect(text).toContain('<svg class="sky" aria-hidden="true">');
      expect(text).not.toMatch(/<(script|img|link|iframe|object|image|use)\b|@import|\son\w+=|url\((?!#)/);
    }
  });
});
