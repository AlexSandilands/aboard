import { describe, expect, it } from "vitest";
import { APP_RESULTS, AppRequest } from "./appControl.ts";
import { COMMANDS } from "./commands/index.ts";

const accepts = (value: unknown) => AppRequest.safeParse(value).success;

describe("what the desktop app takes", () => {
  it("is every app command but the one that starts it", () => {
    const listed = COMMANDS.filter((c) => c.group === "app").map((c) => c.name);
    const taken = AppRequest.options.map((o) => o.shape.command.value);
    expect(["app open", ...taken].toSorted()).toEqual(listed.toSorted());
    expect(Object.keys(APP_RESULTS).toSorted()).toEqual(taken.toSorted());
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
});
