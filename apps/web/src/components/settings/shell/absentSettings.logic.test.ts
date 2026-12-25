import { type GithubStatus, type MachineBoardAccess, OFFERED_PROVIDERS, type OldBoardsView } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { absentSettings, type ServerFacts } from "./absentSettings.logic";
import { settingsIndex } from "./settingsIndex.logic";

/** One machine, with every provider's CLI. */
const boardAccess = [
  {
    machineId: "m1",
    needsUpdate: false,
    providers: OFFERED_PROVIDERS.map((provider) => ({ provider, state: "connected" })),
  },
] as MachineBoardAccess[];
const switched = (enabled: boolean) => OFFERED_PROVIDERS.map((id) => ({ id, enabled }));

const facts = (over: Partial<ServerFacts> = {}): ServerFacts => ({
  signIn: "local",
  backups: { bucket: null },
  oldBoards: { data: { found: false } as OldBoardsView, error: null },
  move: { move: null, arrived: null, movedTo: null },
  github: undefined,
  providers: switched(true),
  boardAccess,
  anyMachine: true,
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

  it("leaves out what a provider's page only has while it is on, and keeps its switch and its machines", () => {
    const off = absentSettings(facts({ providers: switched(false) }));
    const on = absentSettings(facts());
    const rows = [
      "codex.handoff-menus",
      "codex.mcp",
      "t3-code.handoff-menus",
      "t3-code.open-links-in",
      "t3-code.agent-threads",
    ];
    for (const row of rows)
      expect([row, off.has(`agents.providers.${row}`), on.has(`agents.providers.${row}`)]).toEqual([row, true, false]);
    for (const row of ["codex", "codex.cli-path", "t3-code", "t3-code.connection"])
      expect(off.has(`agents.providers.${row}`)).toBe(false);
    // Board access has no row while no machine has the CLI.
    expect(absentSettings(facts({ boardAccess: [] })).has("agents.providers.codex.mcp")).toBe(true);
  });

  it("leaves out the machines' rows until the first machine joins, and keeps what is the app's own", () => {
    const none = absentSettings(facts({ boardAccess: [], anyMachine: false }));
    const joined = absentSettings(facts());
    for (const row of ["claude-code.cli-path", "codex.cli-path", "antigravity.cli-path", "t3-code.connection"])
      expect([row, none.has(`agents.providers.${row}`), joined.has(`agents.providers.${row}`)]).toEqual([
        row,
        true,
        false,
      ]);
    for (const row of ["codex", "codex.handoff-menus", "t3-code", "t3-code.open-links-in", "t3-code.agent-threads"])
      expect([row, none.has(`agents.providers.${row}`)]).toEqual([row, false]);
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
    const all = [
      ...absentSettings(facts()),
      ...absentSettings(facts({ providers: switched(false), anyMachine: false })),
    ];
    expect(all.filter((id) => !ids.has(id))).toEqual([]);
  });
});
