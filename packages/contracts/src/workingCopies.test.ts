import { describe, expect, it } from "vitest";
import { CHANGE_LOG_FORMAT_FIXTURES } from "./fixtures/changeLogFormats.ts";
import {
  CHANGE_LOG_FORMAT,
  CHANGE_LOG_UPGRADERS,
  ChangeLogFormatError,
  StoredChangeLogEntry,
  readChangeLogEntry,
} from "./workingCopies.ts";

// The rule (docs/features/fleet.md#the-logs-format): a board reads every format a runner ever wrote.
// `fixtures/changeLogFormats.ts` holds entries exactly as each format stored them, one of each kind.

const fixtures = new Map(
  Object.entries(CHANGE_LOG_FORMAT_FIXTURES).map(
    ([format, entries]) => [Number(format), StoredChangeLogEntry.array().parse(entries)] as const,
  ),
);

describe("the change log's format", () => {
  it("has a fixture for every format up to the current one", () => {
    const formats = Array.from({ length: CHANGE_LOG_FORMAT }, (_, i) => i + 1);
    expect([...fixtures.keys()].toSorted((a, b) => a - b)).toEqual(formats);
    // The kinds each format could write: format 2 added a machine's runs and notifications; format 3 renamed things.
    const kinds: Record<number, string[]> = {
      1: ["state", "created", "released"],
      2: ["state", "created", "released", "run", "notice"],
      3: ["state", "created", "released", "run", "notice"],
    };
    for (const [format, entries] of fixtures) {
      expect(entries.every((e) => e.version === format)).toBe(true);
      expect(new Set(entries.map((e) => e.kind))).toEqual(new Set(kinds[format]));
    }
  });

  it("has a step from every older format to the next", () => {
    const steps = Array.from({ length: CHANGE_LOG_FORMAT - 1 }, (_, i) => i + 1);
    expect(Object.keys(CHANGE_LOG_UPGRADERS).map(Number)).toEqual(steps);
  });

  it("reads every entry of every older format as the current one", () => {
    for (const entries of fixtures.values()) {
      for (const stored of entries) {
        const entry = readChangeLogEntry(stored);
        expect(entry).toMatchObject({
          id: stored.id,
          kind: stored.kind,
          taskId: stored.taskId,
          at: stored.at,
        });
        // What each kind carries: a run, a notification, someone else's pull request, or the task's state.
        const carried =
          entry.kind === "run"
            ? entry.payload.run.id
            : entry.kind === "repo_pr"
              ? "url" in entry.payload
                ? entry.payload.url
                : JSON.stringify(entry.payload)
              : entry.kind === "notice"
                ? "notice" in entry.payload
                  ? entry.payload.notice.dedupeKey
                  : JSON.stringify(entry.payload.resolve)
                : entry.payload.state.task.title;
        expect(carried).toEqual(expect.any(String));
      }
    }
    const made = readChangeLogEntry(fixtures.get(1)![1]!);
    expect(made.kind === "created" && made.payload.identity).toMatchObject({ numberPrefix: "E", number: 7 });
  });

  it("reads Sail's names from before the rename", () => {
    const [state, , , , notice] = fixtures.get(2)!;
    const { state: was } = state!.payload as { state: { task: object } };
    const upgraded = readChangeLogEntry({
      ...state!,
      payload: {
        state: {
          ...was,
          task: {
            ...was.task,
            autopilot: false,
            attentionRequest: { message: "Look", actor: "autopilot", requestedAt: state!.at },
          },
          reviews: [
            {
              id: "r1",
              round: 1,
              cycle: 1,
              status: "submitted",
              trigger: "move",
              openedBy: "autopilot",
              reviewer: "autopilot",
              skill: null,
              headSha: null,
              summary: null,
              error: null,
              nudgedAt: null,
              createdAt: state!.at,
              updatedAt: state!.at,
              completedAt: null,
              findings: [
                {
                  id: "f1",
                  position: 0,
                  severity: "minor",
                  file: null,
                  line: null,
                  title: "A nit",
                  body: null,
                  suggestion: null,
                  status: "fixed",
                  resolutionNote: null,
                  resolvedBy: "autopilot",
                  resolvedAt: state!.at,
                  createdAt: state!.at,
                },
              ],
            },
          ],
        },
        events: [
          { at: state!.at, actor: "autopilot", type: "autopilot_run", payload: { title: "Fix PRs" } },
          { at: state!.at, actor: "claude", type: "updated", payload: { fields: ["title", "autopilot"] } },
        ],
      },
    });
    if (upgraded.kind !== "state") throw new Error("not a state");
    expect(upgraded.payload.state.task).toMatchObject({ sail: false, attentionRequest: { actor: "sail" } });
    expect(upgraded.payload.state.reviews![0]).toMatchObject({
      openedBy: "sail",
      reviewer: "sail",
      findings: [{ resolvedBy: "sail" }],
    });
    expect(upgraded.payload.events).toEqual([
      { at: state!.at, actor: "sail", type: "sail_run", payload: { title: "Fix PRs" } },
      { at: state!.at, actor: "claude", type: "updated", payload: { fields: ["title", "sail"] } },
    ]);

    const raised = {
      ...(notice!.payload as { notice: object }).notice,
      kind: "autopilot_failed",
      dedupeKey: "autopilot:1",
    };
    expect(readChangeLogEntry({ ...notice!, payload: { notice: raised } }).payload).toMatchObject({
      notice: { kind: "sail_failed", dedupeKey: "sail:1" },
    });
    const resolve = { keyPrefix: "autopilot-paused:fix_prs:p1:" };
    expect(readChangeLogEntry({ ...notice!, payload: { resolve } }).payload).toEqual({
      resolve: { keyPrefix: "sail-paused:fix_prs:p1:" },
    });
  });

  it("ignores what a newer writer of the same format added", () => {
    const stored = fixtures.get(CHANGE_LOG_FORMAT)![0]!;
    const withMore = { ...stored, payload: { ...(stored.payload as Record<string, unknown>), somethingNew: true } };
    expect(readChangeLogEntry(withMore)).toEqual(readChangeLogEntry(stored));
  });

  it("refuses a format newer than it knows, and an entry it can't read, by name", () => {
    const stored = fixtures.get(CHANGE_LOG_FORMAT)![0]!;
    expect(() => readChangeLogEntry({ ...stored, version: CHANGE_LOG_FORMAT + 1 })).toThrow(ChangeLogFormatError);
    expect(() => readChangeLogEntry({ ...stored, version: CHANGE_LOG_FORMAT + 1 })).toThrow(
      `Log entry ${stored.id} is in format ${CHANGE_LOG_FORMAT + 1}; this version reads up to ${CHANGE_LOG_FORMAT}`,
    );
    expect(() => readChangeLogEntry({ ...stored, payload: { state: null } })).toThrow(ChangeLogFormatError);
    expect(() => readChangeLogEntry({ ...stored, kind: "unheard-of" })).toThrow(ChangeLogFormatError);
  });
});
