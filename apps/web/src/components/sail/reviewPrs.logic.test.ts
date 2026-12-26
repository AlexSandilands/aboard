import type { SailConfig, SailMode } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  approveHeaderLoss,
  approveHeaderWrites,
  approveOn,
  approveRowWrite,
  peopleIn,
  peopleResetWrite,
  peopleRoster,
  peopleBoardWrite,
  peopleRowWrite,
  reviewRowDiffers,
  sourceHeaderLoss,
  sourceHeaderWrites,
  sourceOn,
  sourceRowWrites,
  type PeopleEdit,
  type ReviewPrsScopes,
  type ReviewPrsWrite,
} from "./reviewPrs.logic";

const scopes = (
  board: SailMode,
  boardConfig: Record<string, unknown>,
  projects: Record<string, { mode?: SailMode; config?: Record<string, unknown> }>,
  epics: ReviewPrsScopes["input"]["epics"] = [],
): ReviewPrsScopes => ({
  input: {
    board,
    projects: Object.entries(projects).map(([id, p]) => ({ id, title: id, mode: p.mode ?? "inherit" })),
    epics,
  },
  board: { ownPrs: true, otherPrs: false, otherAuthors: "", otherApprove: false, ...boardConfig },
  projects: Object.fromEntries(Object.entries(projects).map(([id, p]) => [id, p.config ?? {}])),
});

describe("sourceOn", () => {
  it("is off where the automation is off, and reads the project's key before the board's", () => {
    const t = scopes("on", { otherPrs: true }, { a: {}, b: { mode: "off" }, c: { config: { otherPrs: false } } });
    expect(sourceOn(t, "a", "otherPrs")).toBe(true);
    expect(sourceOn(t, "b", "otherPrs")).toBe(false);
    expect(sourceOn(t, "c", "otherPrs")).toBe(false);
  });

  it("keeps today's board-level settings as the All projects row", () => {
    const t = scopes("on", { otherPrs: true, otherAuthors: "alice", otherApprove: true }, { a: {} });
    expect(sourceOn(t, "a", "ownPrs")).toBe(true);
    expect(peopleIn(t, "a")).toEqual(["alice"]);
    expect(approveOn(t, "a")).toBe(true);
  });
});

describe("sourceRowWrites", () => {
  it("turns a project on for its source, with the mode and the source's key in one write", () => {
    expect(sourceRowWrites(scopes("inherit", {}, { a: {} }), "a", "otherPrs", true)).toEqual([
      { target: { kind: "project", id: "a" }, mode: "on", config: { ownPrs: false, otherPrs: true } },
    ]);
  });

  it("stores nothing when the board already gives the value, keeping the project on", () => {
    expect(sourceRowWrites(scopes("on", {}, { a: {} }), "a", "ownPrs", true)).toEqual([]);
    expect(sourceRowWrites(scopes("on", {}, { a: {} }), "a", "otherPrs", true)).toEqual([
      { target: { kind: "project", id: "a" }, config: { otherPrs: true } },
    ]);
  });

  it("keeps the project on while the other source is, and turns it off with the last one", () => {
    const both = scopes("on", {}, { a: { config: { otherPrs: true } } });
    expect(sourceRowWrites(both, "a", "ownPrs", false)).toEqual([
      { target: { kind: "project", id: "a" }, config: { ownPrs: false } },
    ]);
    const only = scopes("on", {}, { a: { config: { ownPrs: false, otherPrs: true } } });
    expect(sourceRowWrites(only, "a", "otherPrs", false)).toEqual([
      { target: { kind: "project", id: "a" }, mode: "off", config: { ownPrs: undefined, otherPrs: undefined } },
    ]);
  });

  it("doesn't bring back a stale source when a switched-off project comes on", () => {
    const off = scopes("inherit", { otherPrs: true }, { a: { mode: "off" } });
    expect(sourceRowWrites(off, "a", "ownPrs", true)).toEqual([
      { target: { kind: "project", id: "a" }, mode: "on", config: { ownPrs: undefined, otherPrs: false } },
    ]);
  });

  it("clears a project's own On when the board gives it again", () => {
    expect(sourceRowWrites(scopes("on", {}, { a: { mode: "on" } }), "a", "otherPrs", true)).toEqual([
      { target: { kind: "project", id: "a" }, mode: "inherit", config: { otherPrs: true } },
    ]);
  });
});

describe("sourceHeaderWrites", () => {
  it("first time on: the board goes straight to On with only that source, the other staying off", () => {
    expect(sourceHeaderWrites(scopes("inherit", {}, { a: {} }), "otherPrs", true)).toEqual([
      { target: { kind: "board" }, mode: "on", config: { ownPrs: false, otherPrs: true } },
    ]);
  });

  it("switching a source off keeps a project running on the other, and its own switch beats the new board", () => {
    const t = scopes("on", {}, { a: {}, b: { config: { otherPrs: true } } });
    expect(sourceHeaderWrites(t, "ownPrs", false)).toEqual([
      { target: { kind: "board" }, mode: "inherit", config: { ownPrs: undefined, otherPrs: undefined } },
      { target: { kind: "project", id: "b" }, mode: "on", config: { ownPrs: false } },
    ]);
  });

  it("keeps Preview on a project still running when the board stops under it", () => {
    const t = scopes("preview", { ownPrs: false, otherPrs: true }, { a: { config: { ownPrs: true } }, b: {} });
    const writes = sourceHeaderWrites(t, "otherPrs", false);
    expect(writes[0]).toEqual({
      target: { kind: "board" },
      mode: "inherit",
      config: { ownPrs: undefined, otherPrs: undefined },
    });
    expect(writes).toContainEqual({
      target: { kind: "project", id: "a" },
      mode: "preview",
      config: { ownPrs: undefined },
    });
  });

  it("turning a source on clears the projects that opted out", () => {
    const t = scopes("on", {}, { a: { mode: "off", config: {} }, b: { config: { otherPrs: false } } });
    const writes = sourceHeaderWrites(t, "otherPrs", true);
    expect(writes[0]).toEqual({ target: { kind: "board" }, config: { ownPrs: undefined, otherPrs: true } });
    expect(writes.slice(1)).toEqual([
      { target: { kind: "project", id: "a" }, mode: "inherit", config: { ownPrs: false } },
      { target: { kind: "project", id: "b" }, config: { otherPrs: undefined } },
    ]);
  });

  it("drops epics' own On when their project ends with no source", () => {
    const t = scopes("on", {}, { a: {} }, [{ id: "e", number: 5, projectId: "a", mode: "on" }]);
    expect(sourceHeaderWrites(t, "ownPrs", false)).toContainEqual({
      target: { kind: "epic", id: "e", projectId: "a" },
      mode: "inherit",
    });
  });
});

describe("sourceHeaderWrites and epics", () => {
  const withEpic = (config: Record<string, unknown>) =>
    scopes("on", {}, { a: { config } }, [{ id: "e", number: 5, projectId: "a", mode: "on" }]);

  it("takes epics' own On with Your PRs off, even where Others' keeps running, and asks first", () => {
    const t = withEpic({ otherPrs: true });
    expect(sourceHeaderWrites(t, "ownPrs", false)).toContainEqual({
      target: { kind: "epic", id: "e", projectId: "a" },
      mode: "inherit",
    });
    expect(sourceHeaderLoss(t, ["a"], "ownPrs", false)).toEqual({ projects: [], epics: 1 });
  });

  it("leaves them with Others' off while Your PRs keeps running", () => {
    const t = withEpic({ otherPrs: true });
    expect(sourceHeaderWrites(t, "otherPrs", false).filter((w) => w.target.kind === "epic")).toEqual([]);
    expect(sourceHeaderLoss(t, ["a"], "otherPrs", false)).toEqual({ projects: ["a"], epics: 0 });
  });
});

describe("sourceHeaderLoss", () => {
  it("names projects with the source on when the board doesn't give it", () => {
    const t = scopes("inherit", {}, { a: { mode: "on", config: { otherPrs: true } }, b: {} });
    expect(sourceHeaderLoss(t, ["a", "b"], "otherPrs", false)).toEqual({ projects: ["a"], epics: 0 });
    expect(sourceHeaderLoss(scopes("on", {}, { a: {} }), ["a"], "ownPrs", false)).toBeNull();
  });

  it("names projects excluded on purpose when turning on", () => {
    const t = scopes("inherit", {}, { a: { mode: "off" }, b: { config: { otherPrs: false } }, c: {} });
    expect(sourceHeaderLoss(t, ["a", "b", "c"], "otherPrs", true)).toEqual({ projects: ["a", "b"], epics: 0 });
  });
});

describe("approve", () => {
  it("stores a row's value only where it differs from the board", () => {
    const t = scopes("on", { otherApprove: true }, { a: {} });
    expect(keysOf(approveRowWrite("a", true), {}, t.board)).toEqual({ otherApprove: undefined });
    expect(keysOf(approveRowWrite("a", false), {}, t.board)).toEqual({ otherApprove: false });
  });

  it("the header clears the own value of each row showing Approve, and leaves a hidden one's opt-out", () => {
    const t = scopes(
      "on",
      {},
      {
        a: { config: { otherPrs: true, otherApprove: true } },
        b: {},
        hidden: { config: { otherApprove: false } },
      },
    );
    expect(approveHeaderWrites(t, false)).toEqual([
      { target: { kind: "board" }, config: { otherApprove: undefined } },
      { target: { kind: "project", id: "a" }, config: { otherApprove: undefined } },
    ]);
  });

  it("asks only about rows that show it", () => {
    const t = scopes(
      "on",
      {},
      {
        a: { config: { otherPrs: true, otherApprove: false } },
        b: { config: { otherApprove: false } },
      },
    );
    expect(approveHeaderLoss(t, ["a", "b"], true)).toEqual({ projects: ["a"], epics: 0 });
  });
});

/** The config keys a write sets, given the scope's own config and the one above it. */
const keysOf = ({ config }: ReviewPrsWrite, own: SailConfig, above: SailConfig) =>
  typeof config === "function" ? config(own, above) : config;

describe("people", () => {
  it("an own list replaces the default, matching the default drops it, and reset returns to it", () => {
    const t = scopes("on", { otherAuthors: "alice, bob" }, { a: { config: { otherAuthors: "carol" } }, b: {} });
    expect(peopleIn(t, "a")).toEqual(["carol"]);
    expect(peopleIn(t, "b")).toEqual(["alice", "bob"]);
    const inProject = (id: string, edit: PeopleEdit) => keysOf(peopleRowWrite(id, edit), t.projects[id]!, t.board);
    expect(inProject("a", { add: ["dan", "carol"] })).toEqual({ otherAuthors: "carol, dan" });
    expect(inProject("b", { add: ["dan"] })).toEqual({ otherAuthors: "alice, bob, dan" });
    expect(inProject("b", { remove: "bob" })).toEqual({ otherAuthors: "alice" });
    expect(keysOf(peopleRowWrite("a", { remove: "dan" }), { otherAuthors: "bob, dan, alice" }, t.board)).toEqual({
      otherAuthors: undefined,
    });
    expect(keysOf(peopleBoardWrite({ remove: "alice" }), t.board, {})).toEqual({ otherAuthors: "bob" });
    expect(peopleResetWrite("a")).toEqual({
      target: { kind: "project", id: "a" },
      config: { otherAuthors: undefined },
    });
  });

  it("an empty own list is nobody, not the default", () => {
    const t = scopes("on", { otherAuthors: "alice" }, { a: { config: { otherAuthors: "" } } });
    expect(peopleIn(t, "a")).toEqual([]);
  });

  it("offers names already used on the board, without repeats", () => {
    const t = scopes("on", { otherAuthors: "alice" }, { a: { config: { otherAuthors: "carol, alice" } }, b: {} });
    expect(peopleRoster(t, ["Mara", null])).toEqual(["alice", "carol", "mara"]);
  });
});

describe("reviewRowDiffers", () => {
  it("sees a differing source, Preview, Approve or an own list; hidden values don't count", () => {
    expect(reviewRowDiffers(scopes("on", {}, { a: {} }), "a")).toBe(false);
    expect(reviewRowDiffers(scopes("on", {}, { a: { config: { otherPrs: true } } }), "a")).toBe(true);
    expect(reviewRowDiffers(scopes("on", {}, { a: { mode: "preview" } }), "a")).toBe(true);
    expect(reviewRowDiffers(scopes("on", {}, { a: { config: { otherApprove: true } } }), "a")).toBe(false);
    expect(reviewRowDiffers(scopes("on", { otherPrs: true }, { a: { config: { otherAuthors: "x" } } }), "a")).toBe(
      true,
    );
  });
});
