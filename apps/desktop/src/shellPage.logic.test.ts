import { describe, expect, it } from "vitest";
import {
  SHELL_ACTION_ORIGIN,
  shellActionOf,
  shellFormAddress,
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

describe("the first run", () => {
  const firstRun = (over: Partial<Extract<ShellPage, { kind: "first-run" }>> = {}): ShellPage => ({
    kind: "first-run",
    oldBoard: null,
    platform: "linux",
    ...over,
  });

  it("offers three places, This computer first and recommended, and nothing else on a new computer", () => {
    const content = shellPageContent(firstRun());
    expect(content.choices?.map((c) => [c.action, c.recommended ?? false])).toEqual([
      ["choose-this-computer", true],
      ["choose-cloud", false],
      ["choose-elsewhere", false],
    ]);
    expect(content.notice).toBeNull();
    expect(content.buttons).toEqual([]);
    expect(html(firstRun())).toContain(`href="${SHELL_ACTION_ORIGIN}/choose-this-computer"`);
  });

  it("says on Windows that Cortex here runs only while the app is open", () => {
    const text = (platform: string) => shellPageContent(firstRun({ platform })).choices![0]!.text;
    expect(text("win32")).toContain("runs while the app is open");
    expect(text("win32")).toContain("always on");
    expect(text("linux")).not.toContain("always on");
  });

  it("says where the boards from before go on each path, and offers a file or keeping them for now", () => {
    const content = shellPageContent(firstRun({ oldBoard: "/home/u/.board" }));
    expect(content.notice).toContain("/home/u/.board");
    expect(content.notice).toContain("Nothing in that folder changes");
    expect(content.notice).toContain("Choose This computer, and Cortex's Settings");
    expect(content.notice).toContain("export them to a file");
    expect(content.buttons.map((b) => b.action)).toEqual(["export-old-boards", "keep-board"]);
  });

  it("follows an export of the old boards to a file", () => {
    const page = (status: "writing" | "written" | "failed") =>
      shellPageContent({ kind: "old-boards-export", status, file: "/home/u/x.boards", lines: "said" });
    expect(page("writing").busy).toBe(true);
    expect(page("writing").text).toContain("/home/u/x.boards");
    expect(page("written").buttons.map((b) => b.action)).toEqual(["show-old-boards-file", "choose-again"]);
    expect(page("written").detail).toBe("said");
    expect(page("failed").buttons.map((b) => b.action)).toEqual(["export-old-boards", "choose-again"]);
  });

  it("says why a choice changed nothing, beside the board from before", () => {
    expect(shellPageContent(firstRun()).notice).toBeNull();
    const notice = shellPageContent(
      firstRun({ refused: "The runner didn't stop.", oldBoard: "/home/u/.board" }),
    ).notice;
    expect(notice).toMatch(/^The runner didn't stop\. Nothing was changed\. This computer has boards/);
  });

  it("goes back unchanged when shown again from the tray after a choice", () => {
    const back = shellPageContent(firstRun({ back: true })).buttons;
    expect(back).toEqual([{ action: "retry", label: "Back" }]);
    expect(shellPageContent(firstRun({ oldBoard: "/home/u/.board", back: true })).buttons.map((b) => b.action)).toEqual(
      ["export-old-boards", "keep-board", "retry"],
    );
  });

  it("asks a Cortex elsewhere's address in a form that needs no script, with the guide for the cloud", () => {
    const page = { kind: "cortex-address", cloud: true, address: "", error: null, checking: false } as const;
    expect(shellPageContent(page).buttons.map((b) => b.action)).toEqual(["open-hosting-guide", "choose-again"]);
    expect(shellPageContent({ ...page, cloud: false }).buttons.map((b) => b.action)).toEqual(["choose-again"]);
    const form = html(page);
    expect(form).toContain(`<form action="${SHELL_ACTION_ORIGIN}/connect" method="get">`);
    expect(form).toContain(`form-action ${SHELL_ACTION_ORIGIN}`);
    expect(form).not.toContain("<script");
  });

  it("keeps what was typed and says why an address wasn't taken", () => {
    const page = {
      kind: "cortex-address",
      cloud: false,
      address: '"><img src=x>',
      error: "Nothing answered at https://nope.example.com.",
      checking: false,
    } as const;
    expect(shellPageContent(page).form?.error).toContain("Nothing answered");
    expect(html(page)).toContain('aria-describedby="address-error"');
    expect(html(page)).toContain('value="&#34;&#62;&#60;img src=x&#62;"');
    const checking = shellPageContent({ ...page, checking: true });
    expect(checking.form).toMatchObject({ disabled: true, submit: "Checking…" });
    expect(checking.busy).toBe(true);
  });

  it("reads the address back from the form's submission, and only from it", () => {
    expect(shellFormAddress(`${SHELL_ACTION_ORIGIN}/connect?address=cortex.example.com`)).toBe("cortex.example.com");
    expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/connect?address=x`)).toBe("connect");
    expect(shellFormAddress(`${SHELL_ACTION_ORIGIN}/retry?address=x`)).toBeNull();
    expect(shellFormAddress("https://cortex.example.com/connect?address=x")).toBeNull();
  });

  it("shows this computer's Cortex starting, and what to do when it didn't", () => {
    expect(shellPageContent({ kind: "cortex-starting" })).toMatchObject({ busy: true, buttons: [] });
    const stopped = shellPageContent({ kind: "cortex-stopped", error: "Port 4319 is in use.", canRestart: true });
    expect(stopped.detail).toBe("Port 4319 is in use.");
    expect(stopped.buttons.map((b) => b.action)).toEqual(["restart-server", "choose-again", "open-logs"]);
  });

  it("offers choosing again where there is no board on this computer to switch to", () => {
    const unreachable = { kind: "unreachable", cortexUrl, error: "timed out", hasLocal: false } as const;
    expect(shellPageContent(unreachable).buttons.map((b) => b.action)).toEqual(["retry", "choose-again"]);
    const cancelled = { kind: "sign-in", cortexUrl, status: "cancelled", error: null, hasLocal: false } as const;
    expect(shellPageContent(cancelled).buttons.map((b) => b.action)).toEqual(["sign-in", "choose-again"]);
  });
});
