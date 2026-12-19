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
  it("offer Try again and choosing where the server runs when Cortex can't be reached", () => {
    const content = shellPageContent({ kind: "unreachable", cortexUrl, error: "timed out", canChoose: true });
    expect(content.title).toBe("Can't reach the server");
    expect(content.buttons.map((b) => b.action)).toEqual(["retry", "choose-again"]);
    expect(content.detail).toBe("timed out");
  });

  it("follow signing in through the browser", () => {
    const actions = (status: Extract<ShellPage, { kind: "sign-in" }>["status"]) =>
      shellPageContent({ kind: "sign-in", cortexUrl, status, error: null, canChoose: true }).buttons.map(
        (b) => b.action,
      );
    expect(actions("idle")).toEqual(["sign-in", "choose-again"]);
    expect(actions("waiting")).toEqual(["sign-in", "cancel-sign-in"]);
    for (const status of ["cancelled", "expired", "failed", "signed-out"] as const) {
      expect(actions(status)).toEqual(["sign-in", "choose-again"]);
    }
  });

  it("run no script, and keep what a server said from being markup", () => {
    const page = html({ kind: "unreachable", cortexUrl, error: "<script>alert(1)</script>", canChoose: true });
    expect(page).toContain("default-src 'none'");
    expect(page).not.toContain("<script>");
    expect(page).toContain("&#60;script&#62;");
  });
});

// code-web-gemini R5: the first run doesn't name Cortex, so the pages after it don't either, and say each thing once.
describe("every page", () => {
  const pages: ShellPage[] = [
    { kind: "unreachable", cortexUrl, error: null, canChoose: true },
    { kind: "cortex-address", cloud: true, address: "", error: null, checking: false },
    { kind: "cortex-address", cloud: false, address: "", error: null, checking: false },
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

  it("says server, not Cortex", () => {
    for (const page of pages) {
      const { title, text, form } = shellPageContent(page);
      expect([page.kind, `${title} ${text}`]).not.toEqual([page.kind, expect.stringContaining("Cortex")]);
      expect(form?.placeholder ?? "").not.toContain("cortex");
    }
  });

  it("names the server it signs in to in the title, with nothing under it to repeat", () => {
    const idle = shellPageContent({ kind: "sign-in", cortexUrl, status: "idle", error: null, canChoose: true });
    expect(idle).toMatchObject({ title: "Sign in to cortex.example.com", text: "" });
    expect(html({ kind: "sign-in", cortexUrl, status: "idle", error: null, canChoose: true })).not.toContain("<p></p>");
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

  // U13: one short line per option, and no jargon.
  it("says each place in one short line, without naming Cortex", () => {
    for (const choice of shellPageContent(firstRun({ oldBoard: "/home/u/.board", platform: "win32" })).choices!) {
      expect(choice.text).not.toMatch(/Cortex|runner/);
      expect(choice.text.split(". ").length).toBeLessThanOrEqual(2);
    }
  });

  it("says on Windows that the server here runs only while the app is open", () => {
    const text = (platform: string) => shellPageContent(firstRun({ platform })).choices![0]!.text;
    expect(text("win32")).toContain("Runs while the app is open");
    expect(text("linux")).not.toContain("while the app is open");
  });

  // U22 (#409): the boards from before come in from the first run, not from a notice that says where to go.
  it("offers to bring the boards from before first, and them in a file for a server elsewhere", () => {
    const content = shellPageContent(firstRun({ oldBoard: "/home/u/.board" }));
    expect(content.notice).toBeNull();
    expect(content.choices?.map((c) => [c.action, c.recommended ?? false])).toEqual([
      ["bring-old-boards", true],
      ["choose-this-computer", false],
      ["choose-cloud", false],
      ["choose-elsewhere", false],
    ]);
    // code-web-astra R8, r2 R6: one click runs the server and opens Settings; the owner confirms the import there.
    expect(content.choices![0]!.text).toBe("Runs here. Confirm the import in Settings.");
    expect(content.choices![1]!.title).toBe("This computer");
    expect(content.buttons.map((b) => b.action)).toEqual(["export-old-boards"]);
    expect(html(firstRun({ oldBoard: "/home/u/.board" }))).toContain(`href="${SHELL_ACTION_ORIGIN}/bring-old-boards"`);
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
    expect(notice).toBe("The runner didn't stop. Nothing was changed.");
  });

  it("goes back unchanged when shown again from the tray after a choice", () => {
    const back = shellPageContent(firstRun({ back: true })).buttons;
    expect(back).toEqual([{ action: "retry", label: "Back" }]);
    expect(shellPageContent(firstRun({ oldBoard: "/home/u/.board", back: true })).buttons.map((b) => b.action)).toEqual(
      ["export-old-boards", "retry"],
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

  // code-web-astra r2 R1: connecting also has this computer run the server's tasks, which the page must say.
  it("says that after sign-in this computer runs tasks for the server, for either place", () => {
    for (const cloud of [true, false]) {
      const page = { kind: "cortex-address", cloud, address: "", error: null, checking: false } as const;
      expect(shellPageContent(page).text).toBe("After sign-in, this computer will run tasks for this server.");
    }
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
    const page = { kind: "cortex-stopped", error: "Port 4319 is in use.", canRestart: true, canChoose: true } as const;
    const stopped = shellPageContent(page);
    expect(stopped.detail).toBe("Port 4319 is in use.");
    expect(stopped.buttons.map((b) => b.action)).toEqual(["restart-server", "choose-again", "open-logs"]);
  });

  it("offer no choice of where the server runs in a development shell, which only attaches to its Cortex", () => {
    const actions = (page: ShellPage) => shellPageContent(page).buttons.map((b) => b.action);
    expect(actions({ kind: "unreachable", cortexUrl, error: null, canChoose: false })).toEqual(["retry"]);
    expect(actions({ kind: "sign-in", cortexUrl, status: "cancelled", error: null, canChoose: false })).toEqual([
      "sign-in",
    ]);
    expect(actions({ kind: "cortex-stopped", error: null, canRestart: true, canChoose: false })).toEqual([
      "restart-server",
      "open-logs",
    ]);
  });
});
