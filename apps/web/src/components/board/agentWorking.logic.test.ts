import type { AgentSessionStatus, SailActiveRun, T3ThreadSnapshot, TaskLink, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { isAgentWorking, type OfflineMachine } from "./agentWorking.logic";

const base = { taskId: "t", label: null, syncedAt: null, createdAt: "", url: "" };

const thread = (snapshot: Partial<T3ThreadSnapshot> | null, machine?: string): TaskLink => ({
  ...base,
  id: "thread",
  kind: "t3_thread",
  ref: { environmentId: "env", threadId: "x", ...(machine ? { machine: { id: machine, name: machine } } : {}) },
  snapshot: snapshot ? { title: "x", status: "done", ...snapshot } : null,
});

const session = (status: AgentSessionStatus | null, machine?: string, inApp = false): TaskLink => ({
  ...base,
  id: "session",
  kind: "agent_session",
  ref: {
    harness: "claude-code",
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
