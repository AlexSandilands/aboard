import { describe, expect, it } from "vitest";
import { CHANGE_LOG_FORMAT_FIXTURES } from "../fixtures/changeLogFormats.ts";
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

const RETIRED = new Set(["state", "created", "released"]);
const currentRun = () => fixtures.get(CHANGE_LOG_FORMAT)!.find((e) => e.kind === "run")!;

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
    const read = [...fixtures.values()].flat().filter((e) => !RETIRED.has(e.kind));
    expect(new Set(read.map((e) => e.kind))).toEqual(new Set(["run", "notice"]));
    for (const stored of read) {
      const entry = readChangeLogEntry(stored);
      expect(entry).toMatchObject({
        id: stored.id,
        kind: stored.kind,
        taskId: stored.taskId,
        at: stored.at,
      });
      // What each kind carries: a run, a notification, or someone else's pull request.
      const carried =
        entry.kind === "run"
          ? entry.payload.run.id
          : entry.kind === "repo_pr"
            ? "url" in entry.payload
              ? entry.payload.url
              : JSON.stringify(entry.payload)
            : "notice" in entry.payload
              ? entry.payload.notice.dedupeKey
              : JSON.stringify(entry.payload.resolve);
      expect(carried).toEqual(expect.any(String));
    }
  });

  it("refuses the kinds a machine wrote of the copies it kept before, which the board passes over unread", () => {
    // A task's state, a task made on the machine, a task given back (ADR 0042): holds.ts skips them before reading.
    const retired = [...fixtures.values()].flat().filter((e) => RETIRED.has(e.kind));
    expect(retired.length).toBe(9);
    for (const stored of retired) expect(() => readChangeLogEntry(stored)).toThrow(ChangeLogFormatError);
  });

  it("reads Sail's names from before the rename", () => {
    const notice = fixtures.get(2)!.find((e) => e.kind === "notice" && "notice" in (e.payload as object))!;
    const raised = {
      ...(notice.payload as { notice: object }).notice,
      kind: "autopilot_failed",
      dedupeKey: "autopilot:1",
    };
    expect(readChangeLogEntry({ ...notice, payload: { notice: raised } }).payload).toMatchObject({
      notice: { kind: "sail_failed", dedupeKey: "sail:1" },
    });
    const resolve = { keyPrefix: "autopilot-paused:fix_prs:p1:" };
    expect(readChangeLogEntry({ ...notice, payload: { resolve } }).payload).toEqual({
      resolve: { keyPrefix: "sail-paused:fix_prs:p1:" },
    });
  });

  it("ignores what a newer writer of the same format added", () => {
    const stored = currentRun();
    const withMore = { ...stored, payload: { ...(stored.payload as Record<string, unknown>), somethingNew: true } };
    expect(readChangeLogEntry(withMore)).toEqual(readChangeLogEntry(stored));
  });

  it("refuses a format newer than it knows, and an entry it can't read, by name", () => {
    const stored = currentRun();
    expect(() => readChangeLogEntry({ ...stored, version: CHANGE_LOG_FORMAT + 1 })).toThrow(ChangeLogFormatError);
    expect(() => readChangeLogEntry({ ...stored, version: CHANGE_LOG_FORMAT + 1 })).toThrow(
      `Log entry ${stored.id} is in format ${CHANGE_LOG_FORMAT + 1}; this version reads up to ${CHANGE_LOG_FORMAT}`,
    );
    expect(() => readChangeLogEntry({ ...stored, payload: { run: null } })).toThrow(ChangeLogFormatError);
    expect(() => readChangeLogEntry({ ...stored, kind: "unheard-of" })).toThrow(ChangeLogFormatError);
  });
});
