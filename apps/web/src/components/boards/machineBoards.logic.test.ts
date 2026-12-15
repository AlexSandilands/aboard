import type { Machine, MachineLocalBoard, MachineLocalBoards, SailLimits } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  boardCell,
  boardRowNote,
  editMachineLimit,
  editOverride,
  machineBoardActions,
  machinePlaces,
  placeBoards,
  placeStatus,
  type MachinePlace,
} from "./machineBoards.logic";

const board = (over: Partial<MachineLocalBoard> = {}): MachineLocalBoard => ({
  id: "aaaaaaaa",
  name: "Main",
  color: 1,
  state: "open",
  error: null,
  isDefault: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
  archivedAt: null,
  taskCount: 3,
  ...over,
});

const local = (over: Partial<MachineLocalBoards> = {}): MachineLocalBoards => ({
  boards: [board(), board({ id: "bbbbbbbb", name: "Side", isDefault: false })],
  at: "2026-12-15T10:00:00.000Z",
  live: true,
  why: null,
  ...over,
});

const place = (over: Partial<Machine> = {}, boards: Partial<MachineLocalBoards> = {}): MachinePlace =>
  ({
    id: "m1",
    name: "bridge",
    connection: "connected",
    lastSeenAt: null,
    ...over,
    localBoards: local(boards),
  }) as MachinePlace;

const totals: SailLimits = {
  maxConcurrent: 4,
  dailyRunCap: 40,
  dailySpendCapUsd: null,
  quietHours: { enabled: false, start: "22:00", end: "07:00" },
};

describe("the boards on other machines", () => {
  it("lists the machines that said which boards they have, by name", () => {
    const machines = [
      place({ id: "2", name: "engine" }),
      { id: "3", name: "attic", localBoards: null } as unknown as Machine,
      place({ id: "1", name: "bridge" }),
    ];
    expect(machinePlaces(machines).map((m) => m.name)).toEqual(["bridge", "engine"]);
  });

  it("says when an offline machine was last seen, and why a connected one can't be changed", () => {
    expect(placeStatus(place())).toMatchObject({ online: true, label: "Online", text: "Online" });
    const away = placeStatus(place({ connection: "unreachable", lastSeenAt: null }, { live: false, why: "x" }));
    expect(away).toMatchObject({
      online: false,
      label: "Offline",
      text: "Not seen yet · nothing can be changed until it is back",
    });
    const closed = placeStatus(place({}, { live: false, why: "No board server runs on bridge now." }));
    expect(closed).toMatchObject({ label: "Can't be changed now", text: "No board server runs on bridge now." });
    expect(closed.empty).toBe("None known: its board server hasn't listed them.");
  });

  it("puts archived boards last", () => {
    const boards = [board({ id: "a", state: "archived" }), board({ id: "b" })];
    expect(placeBoards(local({ boards })).map((b) => b.id)).toEqual(["b", "a"]);
  });

  it("offers what the Boards page there does, only while it can be changed and to whoever manages boards", () => {
    const list = local();
    expect(machineBoardActions(list.boards[0]!, list, true)).toEqual({
      rename: true,
      archive: true,
      restore: false,
      retry: false,
      delete: false,
    });
    // Nothing while it is offline, or for someone who doesn't manage boards.
    expect(Object.values(machineBoardActions(list.boards[0]!, { ...list, live: false }, true))).not.toContain(true);
    expect(Object.values(machineBoardActions(list.boards[0]!, list, false))).not.toContain(true);
    // The last one in use isn't archived; an archived one is restored or deleted.
    const archived = local({ boards: [board(), board({ id: "x", state: "archived" })] });
    expect(machineBoardActions(archived.boards[0]!, archived, true).archive).toBe(false);
    expect(machineBoardActions(archived.boards[1]!, archived, true)).toMatchObject({ restore: true, delete: true });
  });
});

describe("the machine's table of boards", () => {
  it("shows a board's own value, or the machine's in gray", () => {
    expect(boardCell(null, totals, "maxConcurrent")).toEqual({ value: "", follows: true, placeholder: "4" });
    expect(boardCell({ maxConcurrent: 2 }, totals, "maxConcurrent")).toEqual({
      value: "2",
      follows: false,
      placeholder: "4",
    });
    expect(boardCell(null, totals, "dailySpendCapUsd").placeholder).toBe("No cap");
    expect(boardCell(null, totals, "quietHours").placeholder).toBe("None");
  });

  it("takes a board's own limit under the machine's, and an empty cell follows the machine again", () => {
    expect(editOverride(null, totals, "maxConcurrent", "2")).toEqual({ limits: { maxConcurrent: 2 } });
    expect(editOverride(null, totals, "maxConcurrent", "6")).toEqual({
      problem: "The machine's own limit is 4, so a board can't have more.",
    });
    // No cap on the machine: any amount is lower.
    expect(editOverride(null, totals, "dailySpendCapUsd", "12.5")).toEqual({ limits: { dailySpendCapUsd: 12.5 } });
    expect(editOverride({ maxConcurrent: 2 }, totals, "maxConcurrent", " ")).toEqual({ limits: null });
    expect(editOverride(null, totals, "dailyRunCap", "1.5")).toMatchObject({ problem: expect.any(String) });
  });

  it("reads quiet hours typed as two times, which replace the machine's", () => {
    expect(editOverride(null, totals, "quietHours", "18:00–8:00")).toEqual({
      limits: { quietHours: { enabled: true, start: "18:00", end: "08:00" } },
    });
    expect(editOverride(null, totals, "quietHours", "evenings")).toMatchObject({ problem: expect.any(String) });
  });

  it("changes the machine's own limits, where an empty cap is none and tasks at once needs a number", () => {
    expect(editMachineLimit("dailyRunCap", "")).toEqual({ input: { dailyRunCap: null } });
    expect(editMachineLimit("maxConcurrent", "")).toMatchObject({ problem: expect.any(String) });
    expect(editMachineLimit("maxConcurrent", "11")).toMatchObject({ problem: expect.any(String) });
    expect(editMachineLimit("quietHours", "")).toEqual({
      input: { quietHours: { enabled: false, start: "22:00", end: "07:00" } },
    });
  });

  it("says under a board what the machine does for it", () => {
    expect(boardRowNote(true, null)).toBe("Follows the machine");
    expect(boardRowNote(true, { maxConcurrent: 2, quietHours: { enabled: true, start: "18:00", end: "08:00" } })).toBe(
      "Own tasks at once, quiet hours",
    );
    expect(boardRowNote(false, null)).toContain("Takes nothing new");
  });
});
