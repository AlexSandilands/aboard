import { describe, expect, it } from "vitest";
import { resolveSail, type SailMode } from "./sail.ts";
import {
  describeWhere,
  whereOffEverywhere,
  whereOnEverywhere,
  whereOwnOn,
  type WhereDescription,
  type WhereInput,
  type WhereState,
  type WhereWrite,
} from "./sailWhere.ts";

const MODES: SailMode[] = ["inherit", "on", "preview", "off"];
const PROJECTS = [
  { id: "p1", title: "storefront" },
  { id: "p2", title: "payments-api" },
  { id: "p3", title: "docs" },
  { id: "p4", title: "infra" },
];
const EPICS = [
  { id: "e5", number: 5, projectId: "p1" },
  { id: "e6", number: 6, projectId: "p2" },
];

const input = (
  board: SailMode,
  projects: Partial<Record<string, SailMode>> = {},
  epics: Partial<Record<string, SailMode>> = {},
): WhereInput => ({
  board,
  projects: PROJECTS.map((p) => ({ ...p, mode: projects[p.id] ?? "inherit" })),
  epics: EPICS.map((e) => ({ ...e, mode: epics[e.id] ?? "inherit" })),
});

/** What the engine's own rule says about a task in the project (and epic): off, in Preview or on. */
function engineState(i: WhereInput, projectId: string, epicId?: string): WhereState {
  const project = i.projects.find((p) => p.id === projectId)!;
  const epic = i.epics.find((e) => e.id === epicId);
  const config = {};
  const resolved = resolveSail([
    { scopeKind: "board", mode: i.board, config },
    { scopeKind: "project", mode: project.mode, config },
    epic ? { scopeKind: "epic", mode: epic.mode, config } : null,
  ]);
  return !resolved.enabled ? "off" : resolved.preview ? "preview" : "on";
}

const engineSays = (i: WhereInput, projectId: string, epicId?: string): boolean =>
  engineState(i, projectId, epicId) !== "off";

/** What the description alone says about the same task. */
function descriptionState(d: WhereDescription, projectId: string, epicId?: string): WhereState {
  const own = d.exceptions.find((e) => e.scope === "project" && e.id === projectId);
  const project: WhereState =
    d.reach === "everywhere"
      ? (own?.mode ?? d.state)
      : d.projects.includes(projectId)
        ? d.previewProjects.includes(projectId)
          ? "preview"
          : "on"
        : "off";
  const epic = d.exceptions.find((e) => e.scope === "epic" && e.id === epicId);
  return epic ? epic.mode : project;
}

/** The input after the writes, as the server would store them. */
function apply(i: WhereInput, writes: readonly WhereWrite[]): WhereInput {
  const next: WhereInput = {
    board: i.board,
    projects: i.projects.map((p) => ({ ...p })),
    epics: i.epics.map((e) => ({ ...e })),
  };
  for (const { target, mode } of writes) {
    if (target.kind === "board") next.board = mode;
    else if (target.kind === "project") next.projects.find((p) => p.id === target.id)!.mode = mode;
    else next.epics.find((e) => e.id === target.id)!.mode = mode;
  }
  return next;
}

describe("describeWhere", () => {
  it("agrees with resolveSail for every combination of modes", () => {
    for (const board of MODES) {
      for (const p1 of MODES) {
        for (const p2 of MODES) {
          for (const e5 of MODES) {
            for (const e6 of MODES) {
              const i = input(board, { p1, p2 }, { e5, e6 });
              const d = describeWhere(i);
              for (const p of PROJECTS) expect(descriptionState(d, p.id)).toBe(engineState(i, p.id));
              for (const e of EPICS) {
                expect(descriptionState(d, e.projectId, e.id)).toBe(engineState(i, e.projectId, e.id));
              }
              // `on` is true exactly when the automation runs somewhere.
              const anywhere =
                PROJECTS.some((p) => engineSays(i, p.id)) || EPICS.some((e) => engineSays(i, e.projectId, e.id));
              expect(d.on).toBe(anywhere);
            }
          }
        }
      }
    }
  });
});

describe("Off everywhere", () => {
  it("leaves nothing running from any combination of modes, and keeps rows set Off", () => {
    for (const board of MODES) {
      for (const p1 of MODES) {
        for (const e5 of MODES) {
          const before = input(board, { p1, p2: "on", p3: "off" }, { e5, e6: "preview" });
          const after = apply(before, whereOffEverywhere(before));
          for (const p of PROJECTS) expect(engineSays(after, p.id)).toBe(false);
          for (const e of EPICS) expect(engineSays(after, e.projectId, e.id)).toBe(false);
          expect(after.projects.find((p) => p.id === "p3")!.mode).toBe("off");
          expect(whereOwnOn(after)).toEqual({ projects: [], epics: [] });
        }
      }
    }
  });
});

describe("the table's header writes", () => {
  it("on leaves every project running, the board's Preview kept, from any combination", () => {
    for (const board of MODES) {
      for (const p1 of MODES) {
        for (const p2 of MODES) {
          for (const e5 of MODES) {
            for (const e6 of MODES) {
              const before = input(board, { p1, p2 }, { e5, e6 });
              const boardBefore: WhereState = board === "on" || board === "preview" ? board : "off";
              const after = apply(before, whereOnEverywhere(before, "on"));
              const next: WhereState = boardBefore === "off" ? "on" : boardBefore;
              for (const p of PROJECTS) expect(engineState(after, p.id)).toBe(next);
              expect(after.projects.every((p) => p.mode === "inherit")).toBe(true);
              for (const e of EPICS) {
                const own = before.epics.find((x) => x.id === e.id)!.mode;
                // An epic's own setting still beats its project, unless it only repeated it.
                expect(engineState(after, e.projectId, e.id)).toBe(own === "inherit" ? next : own);
                expect(after.epics.find((x) => x.id === e.id)!.mode).toBe(own === next ? "inherit" : own);
              }
            }
          }
        }
      }
    }
  });
});
