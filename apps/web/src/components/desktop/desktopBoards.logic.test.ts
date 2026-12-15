import type { DesktopBoards } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { choiceOf, choiceValue, groupProblem, pickerGroups, shownValue } from "./desktopBoards.logic";

const boards: DesktopBoards = {
  shown: { server: "cortex", board: "bbbbbbbb" },
  cortexUrl: "https://cortex.example.com",
  groups: [
    {
      server: "local",
      status: "ok",
      error: null,
      boards: [{ id: "aaaaaaaa", name: "Home", color: 210, archived: false, isDefault: true }],
    },
    {
      server: "cortex",
      status: "ok",
      error: null,
      boards: [
        { id: "cccccccc", name: "Work", color: 150, archived: false, isDefault: true },
        { id: "bbbbbbbb", name: "Old", color: 25, archived: true, isDefault: false },
      ],
    },
  ],
  signIn: { status: "idle", error: null },
  canChangeCortex: true,
};

describe("the board picker", () => {
  it("groups the boards by server, the default board as its server's start page", () => {
    expect(pickerGroups(boards)).toEqual([
      { server: "local", label: "This computer", options: [{ value: "local:", label: "Home" }] },
      {
        server: "cortex",
        label: "Cortex",
        options: [
          { value: "cortex:", label: "Work" },
          { value: "cortex:bbbbbbbb", label: "Old (archived)" },
        ],
      },
    ]);
  });

  it("marks the board on screen, also when it was asked for by its id", () => {
    expect(shownValue(boards)).toBe("cortex:bbbbbbbb");
    expect(shownValue({ ...boards, shown: { server: "cortex", board: "cccccccc" } })).toBe("cortex:");
  });

  it("reads a value back", () => {
    expect(choiceOf(choiceValue({ server: "local", board: null }))).toEqual({ server: "local", board: null });
    expect(choiceOf("cortex:bbbbbbbb")).toEqual({ server: "cortex", board: "bbbbbbbb" });
    expect(choiceOf("elsewhere:x")).toBeNull();
  });

  it("leaves out a server with nothing to pick, and says why", () => {
    const signedOut = { ...boards.groups[1]!, status: "signed-out" as const, boards: [] };
    expect(pickerGroups({ ...boards, groups: [boards.groups[0]!, signedOut] }).map((g) => g.server)).toEqual(["local"]);
    expect(groupProblem(signedOut)).toMatch(/isn't signed in/);
    expect(groupProblem({ ...signedOut, status: "unreachable", error: "timed out" })).toBe(
      "Can't be reached: timed out",
    );
    expect(groupProblem({ ...signedOut, status: "not-set" })).toBeNull();
  });
});
