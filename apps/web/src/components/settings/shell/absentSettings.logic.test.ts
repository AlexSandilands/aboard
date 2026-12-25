import type { GithubStatus, OldBoardsView } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { absentSettings, type ServerFacts } from "./absentSettings.logic";
import { settingsIndex } from "./settingsIndex.logic";

const facts = (over: Partial<ServerFacts> = {}): ServerFacts => ({
  signIn: "local",
  backups: { bucket: null },
  oldBoards: { data: { found: false } as OldBoardsView, error: null },
  move: { move: null, arrived: null, movedTo: null },
  github: undefined,
  thisComputer: false,
  ...over,
});

describe("absentSettings", () => {
  it("leaves out what this computer's own Cortex has nothing of", () => {
    expect([...absentSettings(facts())].sort()).toEqual([
      "board.data.backup-bucket",
      "integrations.github.gh",
      "server.boards.old",
      "server.fleet.this-computer",
      "server.moves.arrived",
      "server.moves.moved-away",
      "server.moves.progress",
    ]);
  });

  it("leaves them out until the server has said", () => {
    const unknown = facts({ signIn: undefined, backups: undefined, move: undefined });
    expect(absentSettings({ ...unknown, oldBoards: { data: undefined, error: null } })).toEqual(
      absentSettings(facts()),
    );
  });

  it("keeps the bucket's row on a hosted Cortex, set or not", () => {
    expect(absentSettings(facts({ signIn: "passkey" })).has("board.data.backup-bucket")).toBe(false);
  });

  it("keeps gh's row where there is a gh that no app takes the place of", () => {
    const gh = { kind: "github", available: false };
    const absent = (app: string, own: object | null) =>
      absentSettings(facts({ github: { app: { state: app }, gh: own } as GithubStatus })).has("integrations.github.gh");
    expect(absent("none", gh)).toBe(false);
    expect(absent("unreadable", gh)).toBe(false);
    expect(absent("connected", gh)).toBe(true);
    // A hosted Cortex has none.
    expect(absent("none", null)).toBe(true);
  });

  it("has the line of the move there is, and no second move beside it", () => {
    const movedTo = {
      address: "https://new.example.com",
      at: "2026-12-23T00:00:00.000Z",
      until: "2026-12-30T00:00:00.000Z",
    };
    const absent = absentSettings(facts({ move: { move: null, arrived: null, movedTo } }));
    expect(absent.has("server.moves.moved-away")).toBe(false);
    expect(absent.has("server.moves.move")).toBe(true);
  });

  it("names only settings the index has", () => {
    const ids = new Set(settingsIndex().map((entry) => entry.id));
    expect([...absentSettings(facts())].filter((id) => !ids.has(id))).toEqual([]);
  });
});
