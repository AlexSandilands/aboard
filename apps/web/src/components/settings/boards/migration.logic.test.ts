import type { BoardMoveRefusal, MigrationBoard, MigrationView, MoveView } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { blocking, boardCounts, canStartMigration, migrationActions, migrationFraction } from "./migration.logic";

const board = (over: Partial<MigrationBoard> = {}): MigrationBoard => ({
  board: { id: "b", name: "Main", color: 200 },
  counts: { tasks: 12, projects: 3, images: 1, machineNumbered: 0, sailRuns: 20, notifications: 0 },
  missingImages: 0,
  projects: [],
  held: [],
  refusals: [],
  ...over,
});

const move = (stage: MoveView["stage"], progress: MoveView["progress"] = null) => ({ stage, progress }) as MoveView;

const migration = (over: Partial<MigrationView> = {}): MigrationView => ({
  id: "m",
  cortexUrl: "https://cortex.example.com",
  stage: "moving",
  boardNames: ["Main", "Side"],
  boards: [],
  machines: [],
  error: null,
  oldRemoved: false,
  oldBoards: [],
  startedAt: "",
  updatedAt: "",
  ...over,
});

describe("boardCounts", () => {
  it("names what each board carries, leaving out what it has none of", () => {
    expect(boardCounts(board())).toBe("12 tasks in 3 projects, 1 image, 20 Sail runs");
  });
});

describe("canStartMigration", () => {
  it("starts once there is an address and nothing in the way, held tasks aside", () => {
    const held: BoardMoveRefusal = { kind: "held", message: "", items: ["#4"] };
    const running: BoardMoveRefusal = { kind: "running", message: "", items: ["#5"] };
    expect(canStartMigration({ boards: [board({ refusals: [held] })] }, { url: "https://c" })).toBe(true);
    expect(blocking(board({ refusals: [held, running] }))).toEqual([running]);
    expect(canStartMigration({ boards: [board({ refusals: [running] })] }, { url: "https://c" })).toBe(false);
    expect(canStartMigration({ boards: [board()] }, { problem: "x" })).toBe(false);
    expect(canStartMigration({ boards: [] }, { url: "https://c" })).toBe(false);
    expect(canStartMigration(undefined, { url: "https://c" })).toBe(false);
  });
});

describe("migrationActions", () => {
  it("cancels until a board is being put on Cortex's list, and retries one that waits", () => {
    expect(migrationActions(migration({ stage: "allowing" }))).toMatchObject({ openCortex: true, cancel: true });
    expect(migrationActions(migration({ boards: [move("done"), move("copying")] }))).toMatchObject({
      cancel: true,
      retry: false,
    });
    expect(migrationActions(migration({ boards: [move("waiting")] })).retry).toBe(true);
    expect(migrationActions(migration({ boards: [move("committing")] })).cancel).toBe(false);
    expect(migrationActions(migration({ stage: "machines" })).cancel).toBe(false);
  });

  it("once done, removes the old copies once, and points the machines not reached again", () => {
    const unreached = { id: "x", name: "x", state: "unreached", why: null, command: "c" } as const;
    const done = migration({ stage: "done", boards: [move("done")], machines: [unreached], oldBoards: ["Main"] });
    expect(migrationActions(done)).toMatchObject({ removeOld: true, machinesAgain: true, dismiss: true });
    expect(migrationActions({ ...done, oldBoards: [] }).removeOld).toBe(false);
    expect(migrationActions(migration({ stage: "cancelled", boards: [move("cancelled")] }))).toMatchObject({
      removeOld: false,
      dismiss: true,
    });
  });

  it("removes the old copies of boards that moved before a migration ended otherwise, but not while it runs", () => {
    const failed = migration({ stage: "failed", boards: [move("done"), move("failed")], oldBoards: ["Main"] });
    expect(migrationActions(failed)).toMatchObject({ removeOld: true, machinesAgain: false });
    expect(migrationActions({ ...failed, stage: "moving" }).removeOld).toBe(false);
  });
});

describe("migrationFraction", () => {
  it("counts the boards on Cortex and the part copied of the one moving", () => {
    expect(migrationFraction(migration({ boards: [move("done"), move("copying", { done: 1, total: 4 })] }))).toBe(
      0.625,
    );
    expect(migrationFraction(migration({ stage: "allowing" }))).toBeNull();
    expect(migrationFraction(migration({ stage: "done" }))).toBe(1);
  });
});
