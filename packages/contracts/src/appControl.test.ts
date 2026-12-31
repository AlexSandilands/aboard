import { describe, expect, it } from "vitest";
import { APP_RESULTS, AppAnswer, AppRequest, AppTheme, themeModesOf } from "./appControl.ts";
import { COMMANDS } from "./commands/index.ts";

const accepts = (value: unknown) => AppRequest.safeParse(value).success;

describe("what the desktop app takes", () => {
  it("is every app command but the one that starts it", () => {
    const listed = COMMANDS.filter((c) => c.group === "app").map((c) => c.name);
    const taken = AppRequest.options.map((o) => o.shape.command.value);
    expect(["app open", ...taken].toSorted()).toEqual(listed.toSorted());
    expect(Object.keys(APP_RESULTS).toSorted()).toEqual(taken.toSorted());
  });

  it("takes each with its own arguments", () => {
    const taken = [
      { command: "app status", args: {} },
      { command: "app show", args: { board: "Home" } },
      { command: "app theme", args: { name: "Tide", dark: true } },
      { command: "app look", args: { contrast: 120, zoom: "off", cardHide: ["labels"] } },
      { command: "app tray", args: { icon: "white" } },
      { command: "app release-notes", args: { show: "off" } },
      { command: "app insiders", args: {} },
      { command: "app update", args: { auto: "on" } },
    ];
    expect(taken.filter((request) => !accepts(request))).toEqual([]);
  });

  it("refuses anything else", () => {
    const others = [
      null,
      "app status",
      [],
      {},
      { command: "app status" },
      { command: "app open", args: {} },
      { command: "app quit", args: {} },
      { command: "boards delete", args: { board: "Home" } },
      { command: "tasks show", args: { task: "1" } },
      { command: "__proto__", args: {} },
      // Known commands with something more, or something else, in them.
      { command: "app status", args: {}, token: "x" },
      { command: "app status", args: { verbose: true } },
      { command: "app show", args: {} },
      { command: "app show", args: { board: "Home", url: "https://evil.example.com" } },
      { command: "app show", args: { board: { id: "x" } } },
      { command: "app look", args: { css: "body{}" } },
      { command: "app look", args: { contrast: "120" } },
      { command: "app look", args: { font: "x".repeat(201) } },
      { command: "app tray", args: { icon: "/etc/passwd" } },
      { command: "app update", args: { install: true } },
    ];
    expect(others.filter(accepts)).toEqual([]);
  });

  it("cuts what the app says to fit, and takes out what would move a terminal's cursor", () => {
    const update = {
      mode: "self-update",
      disabledReason: null,
      currentVersion: "1.0.0",
      autoCheck: true,
      status: "error",
      version: null,
      percent: null,
      checkedAt: 1,
      error: `\u001b[2J${"x".repeat(2000)}`,
      noticeVia: null,
    };
    const { error } = APP_RESULTS["app update"].parse({ update, asks: false }).update;
    expect(error).toMatch(/^ \[2Jx+$/);
    expect(error).toHaveLength(1000);
  });

  it("knows which mode of the theme was asked for", () => {
    expect(themeModesOf({ name: "Tide" })).toEqual([]);
    expect(themeModesOf({ dark: true, light: false })).toEqual(["dark"]);
    expect(themeModesOf({ dark: true, system: true })).toEqual(["dark", "system"]);
  });
});

describe("what it answers", () => {
  it("can't move a terminal's cursor", () => {
    const said = AppAnswer.parse({ ok: false, code: "X", error: "no\u001b[2J\nboard" });
    expect(said).toMatchObject({ error: "no [2J board" });
    const side = { id: "a", name: "A\u0007" };
    const theme = AppTheme.parse({ mode: "dark", shown: "dark", light: side, dark: side, themes: [] });
    expect(theme.dark.name).toBe("A ");
  });
});
