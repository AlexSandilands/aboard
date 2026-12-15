import { describe, expect, it } from "vitest";
import {
  SHELL_ACTION_ORIGIN,
  shellActionOf,
  shellPageContent,
  shellPageUrl,
  type ShellPage,
} from "./shellPage.logic.ts";

const cortexUrl = "https://cortex.example.com";
const html = (page: ShellPage) => decodeURIComponent(shellPageUrl(page, "Aboard").split(",")[1]!);

describe("the app's own pages", () => {
  it("offer Try again and Switch to this computer when Cortex can't be reached", () => {
    const content = shellPageContent({ kind: "unreachable", cortexUrl, error: "timed out" });
    expect(content.title).toBe("Can't reach Cortex");
    expect(content.buttons.map((b) => b.action)).toEqual(["retry", "show-local"]);
    expect(content.detail).toBe("timed out");
  });

  it("follow signing in through the browser", () => {
    const actions = (status: Extract<ShellPage, { kind: "sign-in" }>["status"]) =>
      shellPageContent({ kind: "sign-in", cortexUrl, status, error: null }).buttons.map((b) => b.action);
    expect(actions("idle")).toEqual(["sign-in", "show-local"]);
    expect(actions("waiting")).toEqual(["sign-in", "cancel-sign-in"]);
    for (const status of ["cancelled", "expired", "failed", "signed-out"] as const) {
      expect(actions(status)).toEqual(["sign-in", "show-local"]);
    }
  });

  it("offer starting this computer's server again, and Cortex when there is one", () => {
    const page = { kind: "local-stopped", error: "port in use", canRestart: true, hasCortex: true } as const;
    expect(shellPageContent(page).buttons.map((b) => b.action)).toEqual(["restart-server", "show-cortex", "open-logs"]);
    expect(shellPageContent({ ...page, canRestart: false, hasCortex: false }).buttons.map((b) => b.action)).toEqual([
      "open-logs",
    ]);
  });

  it("run no script, and keep what a server said from being markup", () => {
    const page = html({ kind: "unreachable", cortexUrl, error: "<script>alert(1)</script>" });
    expect(page).toContain("default-src 'none'");
    expect(page).not.toContain("<script>");
    expect(page).toContain("&#60;script&#62;");
  });
});

describe("their buttons", () => {
  it("are links to a reserved name, read back as actions", () => {
    expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/retry`)).toBe("retry");
    expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/sign-in`)).toBe("sign-in");
    expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/rm-rf`)).toBeNull();
    expect(shellActionOf("https://cortex.example.com/retry")).toBeNull();
    expect(shellActionOf("not a url")).toBeNull();
  });
});
