import {
  type DeviceList,
  type GithubStatus,
  type MachineBoardAccess,
  OFFERED_PROVIDERS,
  type OldBoardsView,
  type Project,
} from "@repo/contracts";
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

/** This browser, unless `current` is null, with the others and what else has a credential. */
const devices = (current: string | null, ...others: object[]) =>
  ({
    current,
    devices: [
      ...(current ? [{ id: current, kind: "browser", askedAt: null, createdAt: "2026-12-01T00:00:00.000Z" }] : []),
      ...others.map((other, i) => ({ id: `d${i}`, askedAt: null, createdAt: "2026-12-02T00:00:00.000Z", ...other })),
    ],
  }) as DeviceList;

const repository = { workspaceRoot: null, repository: "github.com/acme/shop", onMachine: null } as Project;
const folder = { ...repository, repository: null, onMachine: { machineId: "m1", folder: "/notes" } } as Project;
const neither = { ...repository, repository: null } as Project;

const facts = (over: Partial<ServerFacts> = {}): ServerFacts => ({
  signIn: "local",
  backups: { bucket: null },
  cortexUpdate: { runBy: "docker" },
  oldBoards: { data: { found: false } as OldBoardsView, error: null },
  move: { move: null, arrived: null, movedTo: null },
  github: undefined,
  providers: switched(true),
  boardAccess,
  devices: devices("here", { kind: "browser" }),
  machines: 2,
  project: { project: repository, general: false },
  boards: { canManage: true },
  thisComputer: false,
  setupGuide: { started: true },
  ...over,
});

describe("absentSettings", () => {
  it("leaves out what this computer's own Cortex has nothing of", () => {
    expect([...absentSettings(facts())].sort()).toEqual([
      "board.data.backup-bucket",
      "integrations.github.gh",
      "project.general.on-machine",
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

  it("leaves the version out of a build from source, and the check to the desktop app that runs Cortex", () => {
    const shown = (cortexUpdate: ServerFacts["cortexUpdate"]) => {
      const ids = absentSettings(facts({ cortexUpdate }));
      return ["version", "check"].filter((row) => !ids.has(`server.updates.${row}`));
    };
    expect(shown({ runBy: "service" })).toEqual(["version", "check"]);
    expect(shown({ runBy: "desktop" })).toEqual(["version"]);
    expect(shown({ runBy: "source" })).toEqual([]);
    expect(shown(undefined)).toEqual([]);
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
    const none = absentSettings(facts({ boardAccess: [], machines: 0 }));
    const joined = absentSettings(facts({ machines: 1 }));
    for (const row of ["claude-code.cli-path", "codex.cli-path", "antigravity.cli-path", "t3-code.connection"])
      expect([row, none.has(`agents.providers.${row}`), joined.has(`agents.providers.${row}`)]).toEqual([
        row,
        true,
        false,
      ]);
    for (const row of ["codex", "codex.handoff-menus", "t3-code", "t3-code.open-links-in", "t3-code.agent-threads"])
      expect([row, none.has(`agents.providers.${row}`)]).toEqual([row, false]);
  });

  it("leaves out a project's Runs on until there are two machines to choose from", () => {
    const hidden = (machines: number) => absentSettings(facts({ machines })).has("project.general.run-on");
    expect([0, 1, 2].map(hidden)).toEqual([true, true, false]);
  });

  it("has of a project's settings only what the project it would open has", () => {
    const shown = (project: ServerFacts["project"], canManage = true) => {
      const ids = absentSettings(facts({ project, boards: { canManage } }));
      return [
        "general.on-machine",
        "general.repository",
        "general.target-branch",
        "general.run-on",
        "checks",
        "danger-zone.move",
      ].filter((id) => !ids.has(`project.${id}`));
    };
    const always = ["general.repository", "checks", "danger-zone.move"];
    expect(shown({ project: repository, general: false }).sort()).toEqual(
      [...always, "general.run-on", "general.target-branch"].sort(),
    );
    expect(shown({ project: folder, general: false }).sort()).toEqual([...always, "general.on-machine"].sort());
    expect(shown({ project: neither, general: false })).toEqual([
      "general.on-machine",
      "general.repository",
      "danger-zone.move",
    ]);
    expect(shown({ project: neither, general: true })).toEqual([]);
    expect(shown({ project: repository, general: false }, false)).not.toContain("danger-zone.move");
    expect(shown(null)).toEqual([]);
  });

  it("has where the owner is signed in, and Sign out everywhere else, only as the page does", () => {
    const shown = (list: DeviceList | undefined) => {
      const ids = absentSettings(facts({ devices: list }));
      return { list: !ids.has("server.devices.list"), signOut: !ids.has("server.devices.sign-out-others") };
    };
    const none = { list: false, signOut: false };
    expect(shown(undefined)).toEqual(none);
    // Nobody signs in on this computer's own Cortex: an app and a machine are no browser sessions.
    expect(shown(devices(null, { kind: "client" }, { kind: "runner", machine: null }))).toEqual(none);
    expect(shown(devices("here", { kind: "client" }))).toEqual({ list: true, signOut: false });
    expect(shown(devices("here", { kind: "browser" }))).toEqual({ list: true, signOut: true });
    // One that asks to manage Cortex is signed in too.
    expect(shown(devices("here", { kind: "browser", askedAt: "2026-12-03T00:00:00.000Z" }))).toEqual({
      list: true,
      signOut: true,
    });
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
      ...absentSettings(facts({ providers: switched(false), machines: 0, devices: undefined, project: null })),
    ];
    expect(all.filter((id) => !ids.has(id))).toEqual([]);
  });

  it("finds the setup guide where this device has it, and who starts the agents once that was chosen", () => {
    const setup = (setupGuide: ServerFacts["setupGuide"]) =>
      [...absentSettings(facts({ setupGuide }))].filter((id) => id.startsWith("board.setup"));
    expect(setup({ started: true })).toEqual([]);
    expect(setup({ started: false })).toEqual(["board.setup.path"]);
    expect(setup(null)).toEqual(["board.setup", "board.setup.guide", "board.setup.path"]);
  });
});
