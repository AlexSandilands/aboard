import { SAIL_ORCHESTRATE, type SailRun, type SailScopeEntry } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  formatCountdown,
  formatPillCountdown,
  lastRunText,
  orchestrateLine,
  pillTimerAt,
  projectHasOrchestrateWork,
} from "./orchestrate.logic";

const MINUTE = 60_000;
const quiet = { quietHours: { enabled: true, start: "22:00", end: "07:00" } };

const entry = (enabled: boolean, everyMinutes = 30): SailScopeEntry => ({
  automation: SAIL_ORCHESTRATE,
  mode: enabled ? "on" : "off",
  config: {},
  lastOnMode: null,
  enabled,
  preview: false,
  source: "project",
  effectiveConfig: { everyMinutes },
});

const state = (patch: Partial<Parameters<typeof orchestrateLine>[0]> = {}) => ({
  enabled: true,
  everyMinutes: 30,
  hold: null,
  running: false,
  requestedAt: null,
  quietUntil: "07:00",
  ...patch,
});

describe("formatCountdown", () => {
  it("shows minutes and seconds, hours from an hour up, never below zero", () => {
    expect(formatCountdown(12 * MINUTE + 34_000)).toBe("12:34");
    expect(formatCountdown(59_500)).toBe("1:00");
    expect(formatCountdown(3_723_000)).toBe("1:02:03");
    expect(formatCountdown(-5_000)).toBe("0:00");
  });

  it("rounds the pill's minutes up so it never reads 0m before the slot", () => {
    expect(formatPillCountdown(30_000)).toBe("<1m");
    expect(formatPillCountdown(11 * MINUTE + 1_000)).toBe("12m");
    expect(formatPillCountdown(120 * MINUTE)).toBe("2h");
    expect(formatPillCountdown(65 * MINUTE)).toBe("1h 5m");
  });
});

describe("orchestrateLine", () => {
  const now = new Date(2026, 9, 17, 13, 44, 30);

  it("counts down to the next slot from everyMinutes", () => {
    const line = orchestrateLine(state({ everyMinutes: 15 }), now);
    expect(line).toMatchObject({ kind: "countdown", text: "Next check in 0:30" });
    expect(line.kind === "countdown" && line.nextAt).toEqual(new Date(2026, 9, 17, 13, 45));
  });

  it("says why no check is coming instead of counting down", () => {
    expect(orchestrateLine(state({ hold: "idle" }), now).text).toBe("Idle: nothing to check");
    expect(orchestrateLine(state({ hold: "unchanged" }), now).text).toBe(
      "Waiting: nothing has changed since the last check",
    );
    expect(orchestrateLine(state({ hold: "paused" }), now).text).toContain("Paused");
    expect(orchestrateLine(state({ hold: "quiet_hours" }), now).text).toBe("Quiet hours: no checks until 07:00");
    expect(orchestrateLine(state({ hold: "daily_cap" }), now).text).toContain("until tomorrow");
    expect(orchestrateLine(state({ enabled: false, hold: "off" }), now).text).toBe("Off in this project");
  });

  it("names the machine it waits for on a cloud board, or asks for one", () => {
    const wait = { reason: "offline" as const, detail: "it's offline" };
    expect(orchestrateLine(state({ hold: "machine", machineName: "attic", wait }), now).text).toBe(
      "Waiting for attic: it's offline",
    );
    expect(orchestrateLine(state({ hold: "machine", machineName: null }), now).text).toBe(
      "Choose a machine: no checks until you do",
    );
    expect(orchestrateLine(state({ hold: "quiet_hours", machineName: "attic" }), now).text).toBe(
      "Quiet hours on attic: no checks until 07:00",
    );
    const full = { reason: "none-free" as const, detail: "attic has no free slot" };
    expect(orchestrateLine(state({ hold: "machine", machineName: null, wait: full }), now).text).toBe(
      "No machine can take it now: attic has no free slot",
    );
  });

  it("counts to the slot of the clock where it runs", () => {
    // Every two hours from midnight: 10:00 in Kolkata is 04:30 in UTC.
    const line = orchestrateLine(
      state({ everyMinutes: 120, timeZone: "Asia/Kolkata" }),
      new Date("2026-01-05T03:00:00Z"),
    );
    expect(line.kind === "countdown" && line.nextAt.toISOString()).toBe("2026-01-05T04:30:00.000Z");
  });

  it("puts a run going or asked for first", () => {
    expect(orchestrateLine(state({ hold: "idle", running: true }), now).kind).toBe("running");
    expect(orchestrateLine(state({ hold: "idle", requestedAt: now.toISOString() }), now).kind).toBe("requested");
    expect(orchestrateLine(state({ hold: "paused", requestedAt: now.toISOString() }), now).text).toContain("Paused");
  });
});

describe("lastRunText", () => {
  const run = (patch: Partial<SailRun>) =>
    ({ status: "succeeded", dryRun: false, createdAt: new Date().toISOString(), ...patch }) as SailRun;

  it("says when it last ran and how it went", () => {
    expect(lastRunText(null)).toBe("No runs yet");
    const finishedAt = new Date(Date.now() - 17 * MINUTE).toISOString();
    expect(lastRunText(run({ finishedAt }))).toBe("Last ran 17m ago · Done");
    expect(lastRunText(run({ status: "failed", finishedAt }))).toBe("Last ran 17m ago · Failed");
    expect(lastRunText(run({ status: "running", startedAt: new Date().toISOString(), finishedAt: null }))).toBe(
      "Started just now",
    );
  });
});

describe("pillTimerAt", () => {
  const now = new Date(2026, 9, 17, 13, 44);
  const base = { entries: [entry(true)], paused: false, running: false, engine: quiet, hasWork: true, now };

  it("is the next slot while Orchestrate is on and has work to look at", () => {
    expect(pillTimerAt(base)).toEqual(new Date(2026, 9, 17, 14, 0));
    expect(pillTimerAt({ ...base, entries: [entry(true, 5)] })).toEqual(new Date(2026, 9, 17, 13, 45));
  });

  it("shows no timer when off, paused, running, idle or in quiet hours at the slot", () => {
    expect(pillTimerAt({ ...base, entries: [entry(false)] })).toBeNull();
    expect(pillTimerAt({ ...base, entries: undefined })).toBeNull();
    expect(pillTimerAt({ ...base, paused: true })).toBeNull();
    expect(pillTimerAt({ ...base, running: true })).toBeNull();
    expect(pillTimerAt({ ...base, hasWork: false })).toBeNull();
    expect(pillTimerAt({ ...base, now: new Date(2026, 9, 17, 21, 50) })).toBeNull();
  });

  it("goes by the machine's clock and limits on a cloud board", () => {
    // 22:30 in Tokyo.
    const at = new Date("2026-01-05T13:30:00Z");
    expect(pillTimerAt({ ...base, now: at, timeZone: "Asia/Tokyo" })).toBeNull();
    expect(pillTimerAt({ ...base, now: at, timeZone: "UTC" })?.toISOString()).toBe("2026-01-05T14:00:00.000Z");
    expect(pillTimerAt({ ...base, waiting: true })).toBeNull();
  });

  it("finds work the way the server does", () => {
    const task = {
      projectId: "p",
      archivedAt: null,
      status: "in_progress" as const,
      attention: [],
      autoMerge: null,
      manual: false,
      links: [],
    };
    expect(projectHasOrchestrateWork([task], "p")).toBe(true);
    expect(projectHasOrchestrateWork([task], "other")).toBe(false);
    expect(projectHasOrchestrateWork([{ ...task, status: "review" }], "p")).toBe(false);
    expect(projectHasOrchestrateWork([{ ...task, status: "review", autoMerge: true }], "p")).toBe(true);
    expect(projectHasOrchestrateWork([{ ...task, manual: true }], "p")).toBe(false);
  });
});
