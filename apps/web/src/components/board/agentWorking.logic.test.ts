import type {
  AgentHarness,
  AgentSessionStatus,
  SailActiveRun,
  T3ThreadSnapshot,
  TaskLink,
  TaskSummary,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { STATUS_LOOK } from "~/components/sessions/statusLook.logic";
import {
  keptParts,
  needsCompactWorkingMark,
  isAgentWorking,
  needsWorkingMark,
  type OfflineMachine,
} from "./agentWorking.logic";

const base = { taskId: "t", label: null, syncedAt: null, createdAt: "", url: "" };

const thread = (snapshot: Partial<T3ThreadSnapshot> | null, machine?: string): TaskLink => ({
  ...base,
  id: "thread",
  kind: "t3_thread",
  ref: { environmentId: "env", threadId: "x", ...(machine ? { machine: { id: machine, name: machine } } : {}) },
  snapshot: snapshot ? { title: "x", status: "done", ...snapshot } : null,
});

let sessions = 0;
const session = (
  status: AgentSessionStatus | null,
  machine?: string,
  inApp = false,
  harness: AgentHarness = "claude-code",
): TaskLink => ({
  ...base,
  id: `session-${(sessions += 1)}`,
  kind: "agent_session",
  ref: {
    harness,
    sessionId: "b76a4a91-3196-48df-a421-9a32d5ac9978",
    cwd: "/x",
    ...(machine ? { machine: { id: machine, name: machine } } : {}),
  },
  snapshot: status ? { status, inApp } : null,
});

const run = (status: SailActiveRun["status"], taskId = "t") => ({ taskId, status });
const heldBy = (machineId: string) => ({ machineId, machineName: machineId }) as TaskSummary["hold"];

const working = (
  links: TaskLink[],
  {
    runs = [],
    offline = [],
    hold = null,
  }: { runs?: ReturnType<typeof run>[]; offline?: OfflineMachine[]; hold?: TaskSummary["hold"] } = {},
) => isAgentWorking({ id: "t", links, hold }, runs, offline);

describe("isAgentWorking", () => {
  it("counts a T3 thread at work, or holding for its own subagents", () => {
    expect(working([thread({ status: "working" })])).toBe(true);
    expect(working([thread({ status: "waiting" })])).toBe(true);
    for (const status of ["done", "idle", "failed"] as const) expect(working([thread({ status })])).toBe(false);
    expect(working([thread(null)])).toBe(false);
  });

  it("leaves out a thread that was settled or archived", () => {
    expect(working([thread({ status: "working", settled: true })])).toBe(false);
    expect(working([thread({ status: "working", archived: true })])).toBe(false);
  });

  it("counts a busy session, not one only known to be open", () => {
    expect(working([session("busy")])).toBe(true);
    for (const status of ["running", "idle", "not_running", "finished", "failed", "unknown", null] as const)
      expect(working([session(status)])).toBe(false);
  });

  it("doesn't count one waiting for the user, unless another works", () => {
    for (const status of ["input", "approval"] as const) {
      expect(working([thread({ status })])).toBe(false);
      expect(working([session(status)])).toBe(false);
      expect(working([thread({ status }), session("busy")])).toBe(true);
    }
  });

  it("leaves a session T3 Code runs out while a thread asks the user something", () => {
    const inT3 = session("busy", undefined, true);
    expect(working([thread({ status: "input" }), inT3])).toBe(false);
    expect(working([thread({ status: "approval" }), inT3])).toBe(false);
    expect(working([thread({ status: "working" }), inT3])).toBe(true);
    // Its own thread isn't linked, or wasn't read yet.
    expect(working([inT3])).toBe(true);
    expect(working([thread(null), inT3])).toBe(true);
    for (const old of [
      { status: "done" },
      { status: "input", settled: true },
      { status: "input", archived: true },
    ] as const)
      expect(working([thread(old), inT3])).toBe(true);
  });

  it("counts a session that can't be of the thread asking", () => {
    const asking = thread({ status: "input", harness: "claude-code" }, "engine");
    expect(working([asking, session("busy", "engine", true)])).toBe(false);
    expect(working([asking, session("busy", "engine", true, "antigravity")])).toBe(true);
    expect(working([asking, session("busy", "bridge", true)])).toBe(true);
    expect(working([asking, session("busy", undefined, true)])).toBe(true);
    // The thread's machine is away, the session's isn't.
    const offline = [{ id: "e", instanceId: "engine" }];
    expect(working([asking, session("busy", "bridge", true)], { offline })).toBe(true);
    expect(working([asking, session("busy", "engine", true)], { offline })).toBe(false);
  });

  it("takes one session at most for each thread asking", () => {
    const asking = thread({ status: "input", harness: "claude-code" });
    const two = [session("busy", undefined, true), session("busy", undefined, true)];
    expect(working([asking, ...two])).toBe(true);
    expect(working([asking, { ...asking, id: "other" }, ...two])).toBe(false);
    // One thread may be of any CLI, so it takes the session the other can't.
    const any = { ...thread({ status: "approval" }), id: "any" };
    const mixed = [session("busy", undefined, true), session("busy", undefined, true, "antigravity")];
    expect(working([any, asking, ...mixed])).toBe(false);
  });

  it("counts a Sail run on this task once it has started", () => {
    expect(working([], { runs: [run("queued")] })).toBe(false);
    expect(working([], { runs: [run("queued"), run("running")] })).toBe(true);
    expect(working([], { runs: [run("running", "other")] })).toBe(false);
  });

  it("doesn't count what an offline machine last said", () => {
    // A hold and a link name a machine by different ids.
    const offline = [{ id: "engine", instanceId: "engine-instance" }];
    expect(working([thread({ status: "working" })], { hold: heldBy("engine"), offline })).toBe(false);
    expect(working([], { runs: [run("running")], hold: heldBy("engine"), offline })).toBe(false);
    expect(working([session("busy")], { hold: heldBy("bridge"), offline })).toBe(true);
    // An epic is held by no machine, but its sessions run on one.
    expect(working([session("busy", "engine-instance")], { offline })).toBe(false);
    expect(
      working([session("busy", "engine-instance"), thread({ status: "working" }, "bridge-instance")], { offline }),
    ).toBe(true);
  });
});

describe("needsWorkingMark", () => {
  it("leaves it to a badge that spins", () => {
    expect(needsWorkingMark(true, STATUS_LOOK.working)).toBe(false);
  });

  it("marks a card with no badge: it was taken off, or there is only a Sail run", () => {
    expect(needsWorkingMark(true, null)).toBe(true);
  });

  it("marks a card whose badge is of another session, which waits for the user or is done", () => {
    expect(needsWorkingMark(true, STATUS_LOOK.needsUser)).toBe(true);
    expect(needsWorkingMark(true, STATUS_LOOK.done)).toBe(true);
  });

  it("marks nothing where no agent works", () => {
    expect(needsWorkingMark(false, null)).toBe(false);
    expect(needsWorkingMark(false, STATUS_LOOK.quiet)).toBe(false);
  });
});

describe("keptParts", () => {
  it("keeps a session badge that spins on its line, and no other", () => {
    expect(keptParts(STATUS_LOOK.working)).toEqual(["thread"]);
    expect(keptParts(STATUS_LOOK.needsUser)).toEqual([]);
    expect(keptParts(null)).toEqual([]);
  });
});

describe("needsCompactWorkingMark", () => {
  it("marks a working card, unless Sail's badge is there to spin", () => {
    expect(needsCompactWorkingMark(true, false)).toBe(true);
    expect(needsCompactWorkingMark(true, true)).toBe(false);
  });

  it("marks nothing where no agent works", () => {
    expect(needsCompactWorkingMark(false, false)).toBe(false);
    expect(needsCompactWorkingMark(false, true)).toBe(false);
  });
});
