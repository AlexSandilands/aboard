import type { Project, TaskStatus, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { EpicBand, Lane, LaneCells } from "./board.logic";
import { cellKey } from "./dnd.logic";
import {
  advanceReveal,
  keyTakesOver,
  laneScrollTop,
  REVEAL_EXPIRY_MS,
  revealProgressFor,
  revealScrollTarget,
  SETTLE_FRAMES,
  SETTLE_MAX_MS,
  SETTLE_PINNED_MS,
  settleReveal,
  type SettleProgress,
  visibleFrom,
  revealStep,
} from "./reveal.logic";

const project = (id: string, collapsed = false): Project => ({
  id,
  title: id,
  workspaceRoot: null,
  workspaceKey: null,
  repository: null,
  icon: null,
  t3ProjectId: null,
  planSkill: null,
  reviewSkill: null,
  reviewModel: null,
  position: id,
  collapsed,
  archivedAt: null,
  createdAt: "",
  updatedAt: "",
});

// Only the id is read.
const task = (id: string) => ({ id }) as TaskSummary;

function cells(byStatus: Partial<Record<TaskStatus, string[]>> = {}): LaneCells {
  const ids = (status: TaskStatus) => (byStatus[status] ?? []).map(task);
  return {
    backlog: ids("backlog"),
    planned: ids("planned"),
    in_progress: ids("in_progress"),
    review: ids("review"),
    done: ids("done"),
  };
}

const band = (id: string, byStatus: Partial<Record<TaskStatus, string[]>>): EpicBand => ({
  id,
  epic: task(id),
  cells: cells(byStatus),
  start: 0,
  end: 0,
});

const lane = (p: Project, parts: Partial<Lane> = {}): Lane => ({
  project: p,
  bands: [],
  cells: cells(),
  epicChildren: {},
  ...parts,
});

describe("revealStep", () => {
  it("shows a loose card", () => {
    const lanes = [lane(project("p"), { cells: cells({ planned: ["t"] }) })];
    expect(revealStep(lanes, "t", {})).toEqual({ kind: "show" });
  });

  it("is hidden when no lane has the card, as when a filter leaves it out", () => {
    const lanes = [lane(project("p"), { cells: cells({ planned: ["other"] }) })];
    expect(revealStep(lanes, "t", {})).toEqual({ kind: "hidden" });
    expect(revealStep([], "t", {})).toEqual({ kind: "hidden" });
  });

  it("expands a collapsed lane first", () => {
    const p = project("p", true);
    const lanes = [lane(p, { cells: cells({ planned: ["t"] }) })];
    expect(revealStep(lanes, "t", {})).toEqual({ kind: "expand-lane", project: p });
  });

  it("expands a collapsed lane for a card in an epic band or a finished epic", () => {
    const p = project("p", true);
    expect(revealStep([lane(p, { bands: [band("e", { planned: ["t"] })] })], "t", {})).toEqual({
      kind: "expand-lane",
      project: p,
    });
    expect(revealStep([lane(p, { epicChildren: { e: [task("t")] } })], "t", {})).toEqual({
      kind: "expand-lane",
      project: p,
    });
  });

  it("expands a folded epic band, but not for the epic's own header", () => {
    const lanes = [lane(project("p"), { bands: [band("e", { planned: ["t"] })] })];
    expect(revealStep(lanes, "t", { e: true })).toEqual({ kind: "expand-band", epicId: "e" });
    expect(revealStep(lanes, "e", { e: true })).toEqual({ kind: "show" });
    expect(revealStep(lanes, "t", {})).toEqual({ kind: "show" });
  });

  it("shows a card inside a finished epic's card", () => {
    const lanes = [lane(project("p"), { cells: cells({ done: ["e"] }), epicChildren: { e: [task("t")] } })];
    expect(revealStep(lanes, "t", {})).toEqual({ kind: "show" });
  });

  it("shows a card in the priority lane, which never folds", () => {
    const lanes = [lane(project("priority"), { priority: true, cells: cells({ in_progress: ["t"] }) })];
    expect(revealStep(lanes, "t", {})).toEqual({ kind: "show" });
  });
});

describe("revealScrollTarget", () => {
  const view = { top: 36, left: 0, bottom: 636, right: 1000 };
  const scroll = { top: 100, left: 20 };

  it("leaves a card that is fully in view alone", () => {
    expect(revealScrollTarget(view, { top: 200, left: 100, bottom: 300, right: 340 }, scroll)).toBeNull();
  });

  it("centres a card below the view, vertically only", () => {
    // Card centre at 950, view centre at 336: scroll down by the difference.
    expect(revealScrollTarget(view, { top: 900, left: 100, bottom: 1000, right: 340 }, scroll)).toEqual({
      top: 100 + 614,
      left: 20,
    });
  });

  it("scrolls up and across for a card above and right of the view", () => {
    expect(revealScrollTarget(view, { top: -400, left: 1200, bottom: -300, right: 1440 }, scroll)).toEqual({
      top: 100 + (-350 - 336),
      left: 20 + (1320 - 500),
    });
  });

  it("treats a card under the sticky header as out of view", () => {
    expect(revealScrollTarget(view, { top: 10, left: 100, bottom: 110, right: 340 }, scroll)?.top).toBeLessThan(100);
  });

  it("aligns the start of a card taller than the view", () => {
    expect(revealScrollTarget(view, { top: 700, left: 100, bottom: 1500, right: 340 }, scroll)).toEqual({
      top: 100 + 664,
      left: 20,
    });
  });
});

describe("advanceReveal", () => {
  const p = project("p");
  const shown = [lane(p, { cells: cells({ planned: ["t"] }) })];
  const base = {
    taskId: "t",
    age: 0,
    lanes: shown,
    collapsedEpics: {},
    expanded: new Set<string>(),
    selectedTaskId: "t",
    taskCloses: false,
    isCollapsed: () => true,
    cardDrawn: () => true,
  };

  it("scrolls once the task is open and its card is drawn", () => {
    expect(advanceReveal(base)).toEqual({ kind: "scroll" });
  });

  it("waits until the task is the open one, and until its card is drawn", () => {
    expect(advanceReveal({ ...base, selectedTaskId: null })).toEqual({ kind: "wait" });
    expect(advanceReveal({ ...base, selectedTaskId: "other" })).toEqual({ kind: "wait" });
    expect(advanceReveal({ ...base, cardDrawn: () => false })).toEqual({ kind: "wait" });
  });

  it("drops a request that expired, even with the card on screen", () => {
    expect(advanceReveal({ ...base, age: REVEAL_EXPIRY_MS + 1 })).toEqual({ kind: "drop", reason: "expired" });
    expect(advanceReveal({ ...base, age: REVEAL_EXPIRY_MS })).toEqual({ kind: "scroll" });
  });

  it("drops a request for a card the filters leave out, and says it is hidden", () => {
    expect(advanceReveal({ ...base, lanes: [lane(p)] })).toEqual({ kind: "drop", reason: "hidden" });
  });

  it("expands what hides the card once, then waits for the board to show it", () => {
    const folded = project("p", true);
    const lanes = [lane(folded, { cells: cells({ planned: ["t"] }) })];
    expect(advanceReveal({ ...base, lanes })).toEqual({ kind: "expand-lane", project: folded });
    // The update was refused (the lane is still folded): no second try, no scroll.
    expect(advanceReveal({ ...base, lanes, expanded: new Set(["p"]) })).toEqual({ kind: "wait" });

    const bands = [lane(p, { bands: [band("e", { planned: ["t"] })] })];
    expect(advanceReveal({ ...base, lanes: bands, collapsedEpics: { e: true } })).toEqual({
      kind: "expand-band",
      epicId: "e",
    });
    expect(advanceReveal({ ...base, lanes: bands, collapsedEpics: { e: true }, expanded: new Set(["e"]) })).toEqual({
      kind: "wait",
    });
  });
});

describe("advanceReveal for a jump that closes the task", () => {
  const p = project("p");
  const many = ["a", "b", "c", "d", "e", "f", "g", "h", "t"];
  const jump = {
    taskId: "t",
    age: 0,
    lanes: [lane(p, { cells: cells({ done: many }) })],
    collapsedEpics: {},
    expanded: new Set<string>(),
    selectedTaskId: null,
    taskCloses: true,
    isCollapsed: () => true,
    cardDrawn: () => true,
  };

  it("expands the collapsed cell that would hide the card again, once", () => {
    expect(advanceReveal(jump)).toEqual({ kind: "expand-cell", rowId: "p", status: "done" });
    expect(advanceReveal({ ...jump, expanded: new Set([cellKey("p", "done")]) })).toEqual({ kind: "wait" });
  });

  it("scrolls without waiting for the task to be the open one", () => {
    expect(advanceReveal({ ...jump, isCollapsed: () => false })).toEqual({ kind: "scroll" });
    expect(advanceReveal({ ...jump, isCollapsed: () => false, cardDrawn: () => false })).toEqual({ kind: "wait" });
  });

  it("leaves a cell alone that shows the card among its first ones", () => {
    expect(advanceReveal({ ...jump, taskId: "a" })).toEqual({ kind: "scroll" });
  });

  it("expands the cell of the band or the finished epic the task is in", () => {
    const bands = [lane(p, { bands: [band("e", { done: many })] })];
    expect(advanceReveal({ ...jump, lanes: bands })).toEqual({ kind: "expand-cell", rowId: "e", status: "done" });
    const epics = [lane(p, { cells: cells({ done: many }), epicChildren: { t: [task("child")] } })];
    expect(advanceReveal({ ...jump, lanes: epics, taskId: "child" })).toEqual({
      kind: "expand-cell",
      rowId: "p",
      status: "done",
    });
  });
});

describe("revealProgressFor", () => {
  it("keeps the progress of the same request, so an expansion isn't repeated", () => {
    const first = revealProgressFor(null, 1);
    first.expanded.add("p");
    expect(revealProgressFor(first, 1)).toBe(first);
  });

  it("starts fresh for a new request, even for the same task", () => {
    const first = revealProgressFor(null, 1);
    first.expanded.add("p");
    const next = revealProgressFor(first, 2);
    expect(next).not.toBe(first);
    expect(next).toEqual({ nonce: 2, expanded: new Set() });
  });
});

describe("visibleFrom", () => {
  it("starts under the column header", () => {
    expect(visibleFrom(50, 37, null)).toBe(87);
  });

  it("starts under the pinned lane when it reaches lower than the header", () => {
    expect(visibleFrom(50, 37, 260)).toBe(260);
  });

  it("ignores a lane that ends above the header's bottom", () => {
    expect(visibleFrom(50, 37, 60)).toBe(87);
  });
});

describe("laneScrollTop", () => {
  const at = {
    laneTop: 900,
    headerBottom: 90,
    pinnedBottom: null,
    pinnedMaxHeight: 300,
    scrollTop: 100,
    maxScrollTop: 5000,
  };

  it("puts the lane under the column header", () => {
    expect(laneScrollTop(at)).toBe(100 + 900 - 90);
    expect(laneScrollTop({ ...at, laneTop: -400, scrollTop: 1000 })).toBe(1000 - 400 - 90);
  });

  it("puts the lane under the pinned priority lane", () => {
    expect(laneScrollTop({ ...at, pinnedBottom: 250 })).toBe(100 + 900 - 250);
  });

  it("counts a pinned lane that hasn't folded up yet at its folded height", () => {
    expect(laneScrollTop({ ...at, scrollTop: 0, pinnedBottom: 1100, laneTop: 1100 })).toBe(1100 - 390);
  });

  it("leaves the board alone when the lane is there, or as near as it scrolls", () => {
    expect(laneScrollTop({ ...at, laneTop: 250.4, pinnedBottom: 250 })).toBeNull();
    expect(laneScrollTop({ ...at, scrollTop: 5000 })).toBeNull();
    expect(laneScrollTop({ ...at, scrollTop: 0, laneTop: 60 })).toBeNull();
  });

  it("stops at the end of the board", () => {
    expect(laneScrollTop({ ...at, maxScrollTop: 600 })).toBe(600);
  });
});

describe("keyTakesOver", () => {
  it("is a key pressed anew", () => {
    expect(keyTakesOver({ key: "ArrowDown", repeat: false })).toBe(true);
    expect(keyTakesOver({ key: "Escape", repeat: false })).toBe(true);
  });

  it("isn't a modifier, or a key held since before", () => {
    for (const key of ["Alt", "Control", "Meta", "Shift"]) {
      expect(keyTakesOver({ key, repeat: false })).toBe(false);
      expect(keyTakesOver({ key, repeat: true })).toBe(false);
    }
    expect(keyTakesOver({ key: "j", repeat: true })).toBe(false);
  });
});

describe("settleReveal", () => {
  const FRAME_MS = 16;

  /** Milliseconds at which the reveal ends, for a card and scroll at `place(frame)`, or null if it never does. */
  function endsAt(place: (frame: number) => { card: number; scroll: number }, pinned = false): number | null {
    let progress: SettleProgress = { at: null, still: 0 };
    for (let frame = 0; frame < 200; frame++) {
      const { card, scroll } = place(frame);
      const at = { card: { top: card, left: 0 }, scroll: { top: scroll, left: 0 } };
      const next = settleReveal(progress, at, { elapsed: frame * FRAME_MS, pinned });
      if (next.done) return frame * FRAME_MS;
      progress = next;
    }
    return null;
  }

  it("ends once the card and the scroll have been still for a few frames", () => {
    expect(endsAt(() => ({ card: 300, scroll: 900 }))).toBe(SETTLE_FRAMES * FRAME_MS);
  });

  it("starts counting again when the card or the scroll moves", () => {
    const after = (2 + SETTLE_FRAMES) * FRAME_MS;
    expect(endsAt((frame) => ({ card: frame < 2 ? 700 : 300, scroll: 900 }))).toBe(after);
    expect(endsAt((frame) => ({ card: 300, scroll: frame < 2 ? 900 : 1300 }))).toBe(after);
  });

  it("counts less than a pixel as still", () => {
    expect(endsAt((frame) => ({ card: 300 + (frame % 2) * 0.4, scroll: 900 }))).toBe(SETTLE_FRAMES * FRAME_MS);
  });

  it("gives a pinned lane time to stick, even with nothing moving", () => {
    const end = endsAt(() => ({ card: 300, scroll: 900 }), true)!;
    expect(end).toBeGreaterThanOrEqual(SETTLE_PINNED_MS);
    expect(end).toBeLessThan(SETTLE_PINNED_MS + FRAME_MS);
  });

  it("gives up on a card that never keeps still", () => {
    const end = endsAt((frame) => ({ card: 300 + frame * 10, scroll: 900 }))!;
    expect(end).toBeGreaterThanOrEqual(SETTLE_MAX_MS);
    expect(end).toBeLessThan(SETTLE_MAX_MS + FRAME_MS);
  });
});
