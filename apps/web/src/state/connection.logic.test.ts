import { describe, expect, it } from "vitest";
import {
  connectTimeout,
  currentBoardTakesWrites,
  taskToMarkRead,
  editingControlsState,
  manageState,
  nextPhase,
  reconnectDelay,
  reopenDelay,
  type ConnectionEvent,
  type ConnectionPhase,
} from "./connection.logic";

const after = (...events: ConnectionEvent[]) => events.reduce<ConnectionPhase>(nextPhase, "opening");

describe("nextPhase", () => {
  it("says nothing of a board that never opened", () => {
    expect(after("lost", "grace-over")).toBe("opening");
  });

  it("counts losses once the board is there, though the stream never opened", () => {
    expect(after("shown", "lost")).toBe("dropped");
    expect(after("shown", "lost", "grace-over")).toBe("offline");
    expect(after("shown", "lost", "grace-over", "ready")).toBe("live");
    // A board that is read again brings no updates back.
    expect(after("ready", "lost", "grace-over", "shown")).toBe("offline");
  });

  it("goes offline only once the grace is over", () => {
    expect(after("ready", "lost")).toBe("dropped");
    expect(after("ready", "lost", "lost")).toBe("dropped");
    expect(after("ready", "lost", "grace-over")).toBe("offline");
  });

  it("ignores a grace that ends after the stream came back", () => {
    expect(after("ready", "lost", "ready", "grace-over")).toBe("live");
  });

  it("stays offline through failed tries, until updates resume", () => {
    expect(after("ready", "lost", "grace-over", "lost", "lost")).toBe("offline");
    expect(after("ready", "lost", "grace-over", "lost", "ready")).toBe("live");
  });
});

describe("reconnectDelay", () => {
  it("doubles up to one second while the wait for the banner runs, then up to five", () => {
    const delays = (downFor: number) => [0, 1, 2, 3, 4, 20].map((failures) => reconnectDelay(failures, downFor));
    expect(delays(7_999)).toEqual([500, 1000, 1000, 1000, 1000, 1000]);
    expect(delays(8_000)).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
  });
});

describe("reopenDelay", () => {
  it("doubles up to two seconds", () => {
    expect([0, 1, 2, 3, 20].map(reopenDelay)).toEqual([500, 1000, 2000, 2000, 2000]);
  });
});

describe("connectTimeout", () => {
  it("is short only while another attempt fits in the 8 seconds after it", () => {
    expect([null, 0, 500, 4_500, 5_000, 60_000].map(connectTimeout)).toEqual([
      10_000, 3_000, 3_000, 3_000, 10_000, 10_000,
    ]);
  });
});

describe("editingControlsState", () => {
  const archived = { archived: true, offline: false };
  // Review R1 of #316: hiding every wrapped control on an archived board blanked task titles and whole Settings pages.
  it("keeps what it wraps on an archived board, disabled, unless it is only an edit action", () => {
    expect(editingControlsState(archived)).toBe("disabled");
    expect(editingControlsState(archived, { hideWhenArchived: true })).toBe("hidden");
  });

  it("only disables while offline, even an edit action", () => {
    expect(editingControlsState({ archived: false, offline: true }, { hideWhenArchived: true })).toBe("disabled");
    expect(editingControlsState({ archived: false, offline: false }, { hideWhenArchived: true })).toBe("enabled");
  });

  it("leaves the server's own controls alone on an archived board", () => {
    expect(editingControlsState(archived, { ofServer: true })).toBe("enabled");
    expect(editingControlsState({ archived: true, offline: true }, { ofServer: true })).toBe("disabled");
  });
});

describe("manageState", () => {
  it("is a yes only once the server has said so, through a read that fails and one that then works", () => {
    expect(manageState({ data: undefined, errorUpdateCount: 0 })).toBe("reading");
    expect(manageState({ data: undefined, errorUpdateCount: 1 })).toBe("unread");
    expect(manageState({ data: { canManage: true }, errorUpdateCount: 1 })).toBe("yes");
    expect(manageState({ data: { canManage: false }, errorUpdateCount: 0 })).toBe("no");
  });

  it("keeps the answer it has while a later read fails", () => {
    expect(manageState({ data: { canManage: true }, errorUpdateCount: 1 })).toBe("yes");
    expect(manageState({ data: { canManage: false }, errorUpdateCount: 1 })).toBe("no");
  });
});

describe("editingControlsState on a device that can't manage Cortex", () => {
  const open = { archived: false, offline: false };
  it("switches off what only one that can manage it changes, and nothing else", () => {
    expect(editingControlsState({ ...open, canManage: false }, { needsManage: true })).toBe("disabled");
    expect(editingControlsState({ ...open, canManage: false })).toBe("enabled");
    expect(editingControlsState({ ...open, canManage: true }, { needsManage: true })).toBe("enabled");
    // Not known yet, or it couldn't be read.
    expect(editingControlsState(open, { needsManage: true })).toBe("disabled");
    expect(editingControlsState(open)).toBe("enabled");
    expect(editingControlsState({ archived: true, offline: false, canManage: true }, { needsManage: true })).toBe(
      "disabled",
    );
  });
});

describe("currentBoardTakesWrites", () => {
  const list = (state: string | null) =>
    ({
      current: "b1",
      boards: state ? [{ id: "b1", state }] : [],
    }) as unknown as Parameters<typeof currentBoardTakesWrites>[0];

  // code-web-gemini R7: only an open board takes a write; a failed one, or one not on the list, refuses it too.
  it("is true only for an open board", () => {
    expect(currentBoardTakesWrites(list("open"))).toBe(true);
    expect(currentBoardTakesWrites(list("archived"))).toBe(false);
    expect(currentBoardTakesWrites(list("failed"))).toBe(false);
    expect(currentBoardTakesWrites(list(null))).toBe(false);
    expect(currentBoardTakesWrites(undefined)).toBe(false);
  });
});

// code-web-astra r2 R5: a direct link to an archived board's task marked its notifications read, which it refused.
describe("taskToMarkRead", () => {
  const list = (state: string) =>
    ({ current: "b1", boards: [{ id: "b1", state }] }) as unknown as Parameters<typeof taskToMarkRead>[1];

  it("waits for the boards list to say the board is open", () => {
    expect(taskToMarkRead("t1", undefined)).toBeNull();
    expect(taskToMarkRead("t1", list("archived"))).toBeNull();
    expect(taskToMarkRead("t1", list("open"))).toBe("t1");
    expect(taskToMarkRead(null, list("open"))).toBeNull();
  });
});
