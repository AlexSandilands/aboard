import {
  customAutomationKey,
  NotStarting,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  type AgentSessionRef,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asRequester } from "../../services/requester.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { ownersTask, projectOnMachine } from "../../test/tasks.ts";
import { startKey, wouldStart } from "../capacity.ts";
import { whyNotStarting } from "./whyNotStarting.ts";

// Every reason a planned task flagged for Sail isn't started (docs/features/sail.md#why-a-task-isnt-starting).

const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
const SESSION = "0a1b2c3d-1111-4222-8333-444455556666";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-03T10:00:00.000Z"));
});
afterEach(() => void vi.useRealTimers());

/** A planned task of the owner's on bridge, flagged, with Start planned on: one the next pass starts. */
function setup() {
  const h = createTestHarness();
  const s = h.services;
  const machine = s.fleet.add({
    instanceId: "bridge-1",
    name: "bridge",
    routes: [{ kind: "socket", deviceId: "d-1" }],
  });
  const project = projectOnMachine(s, machine.id, "Alpha", "github.com/acme/app");
  const task = ownersTask(s, { projectId: project.id, title: "Build", plan, sail: true });
  const mode = (to: "on" | "off" | "preview", scope: "board" | "project" = "board") =>
    asOwner(() => s.sail.setScope(scope, scope === "board" ? null : project.id, SAIL_START_PLANNED, { mode: to }));
  mode("on");
  let taken: string | null = null;
  const away = new Set<string>();
  const why = (id = task.id) => {
    const found = whyNotStarting(
      s,
      id,
      new Date(),
      () => taken,
      (on) => away.has(on),
    );
    return found && NotStarting.parse(found);
  };
  const run = (automation: string, taskId: string, dedupeKey: string) =>
    s.sail.start(
      s.sail.record({ automation, candidate: { dedupeKey, summary: "Run", taskId }, dryRun: false, startsAgent: true })!
        .id,
    );
  const session = (harness: AgentSessionRef["harness"] = "codex") =>
    s.links.add(
      task.id,
      { agentSession: { harness, sessionId: SESSION, cwd: "/work", machine: { id: "bridge-1", name: "bridge" } } },
      "codex",
    );
  const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
  return {
    ...h,
    s,
    machine,
    project,
    task,
    mode,
    why,
    run,
    session,
    later,
    away,
    /** Why no machine can take the task, as `whyNotTaken` would say. */
    notTaken: (reason: string | null) => (taken = reason),
    would: () => wouldStart(s, s.tasks.summary(task.id)),
  };
}

describe("why Sail isn't starting a planned task", () => {
  it("says nothing of one that goes on the next pass, isn't one it starts, or waits for approval", () => {
    const { s, task, project, why, would } = setup();
    expect(why()).toBeNull();
    expect(would()).toBe(true);

    asOwner(() => s.sail.setPaused(true));
    s.tasks.update(task.id, { sail: false }, "user");
    expect(why()).toBeNull();
    s.tasks.update(task.id, { sail: true }, "user");
    expect(why()).not.toBeNull();
    s.tasks.move(task.id, { status: "backlog" }, "user");
    expect(why()).toBeNull();

    const theirs = asRequester({ kind: "client", id: "c-1", name: "agent" }, () =>
      s.tasks.create({ projectId: project.id, title: "Theirs", plan, sail: true }),
    );
    expect(why(theirs.id)).toBeNull();
  });

  it("names the switch that is off, and whose it is", () => {
    const { s, mode, why } = setup();
    asOwner(() => s.sail.setPaused(true));
    expect(why()).toEqual({ about: "sail", reason: "Sail is paused", setting: "pause_sail" });
    asOwner(() => s.sail.setPaused(false));
    mode("off");
    expect(why()).toEqual({ about: "sail", reason: "Start planned tasks is off", setting: "start_planned" });
    mode("on");
    mode("off", "project");
    expect(why()?.reason).toBe("Start planned tasks is off for its project");
    mode("preview", "project");
    expect(why()?.reason).toBe("Start planned tasks is in Preview for its project, so it starts nothing");
  });

  it("says that the task is blocked, or its project has nothing to work in", () => {
    const { s, task, project, why } = setup();
    const blocker = ownersTask(s, { projectId: project.id, title: "First", plan });
    s.tasks.update(task.id, { addBlockedBy: [blocker.id] }, "user");
    expect(why()).toEqual({ about: "task", reason: "it's blocked by unfinished tasks" });

    const general = s.projects.create({ title: "Loose" });
    const loose = ownersTask(s, { projectId: general.id, title: "Loose", plan, sail: true });
    expect(why(loose.id)).toMatchObject({ about: "task", reason: expect.stringContaining("no repository or folder") });
  });

  it("says nothing while Sail starts it, and that its attempt is used once that ended", () => {
    const { s, task, why, run, would } = setup();
    const start = run(SAIL_START_PLANNED, task.id, startKey(s.tasks.summary(task.id)));
    expect(why()).toBeNull();
    s.sail.finish(start.id, { status: "failed", error: "It fell over", needsAttention: true });
    // One that failed can be retried.
    expect(why()).toMatchObject({ about: "attempt", runId: start.id });
    expect(would()).toBe(false);
    s.sail.retry(start.id, "user");
    expect(why()).toBeNull();
    expect(would()).toBe(true);
  });

  it("offers no retry of an attempt that did start its agent", () => {
    const { s, task, why, run } = setup();
    const start = run(SAIL_START_PLANNED, task.id, startKey(s.tasks.summary(task.id)));
    s.sail.finish(start.id, { status: "succeeded", summary: "Started" });
    expect(why()).toMatchObject({ about: "attempt" });
    expect(why()).not.toHaveProperty("runId");
  });

  it("names an agent known to be at work, by its CLI and machine", () => {
    const { s, session, later, why, would } = setup();
    const link = session();
    later(5);
    s.links.setSnapshot(link.id, { status: "busy", inApp: false });
    expect(why()).toEqual({ about: "working", reason: "its Codex session on bridge is still working" });
    expect(would()).toBe(false);
    s.links.setSnapshot(link.id, { status: "input", inApp: false });
    expect(why()).toEqual({ about: "working", reason: "its Codex session on bridge is waiting for an answer" });
    // Its turn is over.
    later(1);
    s.links.setSnapshot(link.id, { status: "idle", inApp: false });
    expect(why()).toBeNull();
    expect(would()).toBe(true);
  });

  it("hands over the link of an agent it can't tell is done", () => {
    const { s, session, later, why } = setup();
    const link = session("antigravity");
    later(5);
    expect(why()).toEqual({
      about: "unsure",
      reason: "its Antigravity session on bridge may still be at work: the board can't see what it is doing",
      linkId: link.id,
    });
    s.links.setSnapshot(link.id, { status: "running", inApp: false });
    expect(why()).toMatchObject({ about: "unsure", reason: expect.stringContaining("still open"), linkId: link.id });
    s.links.remove(link.id, "user");
    expect(why()).toBeNull();
  });

  it("says when another of Sail's runs is at work on it", () => {
    const { task, why, run } = setup();
    run(customAutomationKey("look"), task.id, "look:1");
    expect(why()).toEqual({
      about: "working",
      reason: "another of Sail's runs with an agent on it is still going",
    });
  });

  it("says why no machine can take it, or that the machine it is for has no room", () => {
    const { s, machine, project, why, notTaken, run } = setup();
    notTaken("bridge is offline");
    expect(why()).toEqual({ about: "machine", reason: "bridge is offline" });
    notTaken(null);
    s.sail.setMachineLimits(machine.id, { maxConcurrent: 1 });
    const other = ownersTask(s, { projectId: project.id, title: "Other", plan });
    s.holds.place(other.id, machine.id, "user");
    const busy = run(SAIL_REVIEW_PRS, other.id, "review:1");
    expect(why()).toEqual({
      about: "room",
      reason: "bridge has no room for another agent now (Agents at once is 1 there)",
    });
    s.sail.finish(busy.id, { status: "succeeded", summary: "Reviewed" });
    expect(why()).toBeNull();
  });

  it("doesn't say an agent works on a machine that is offline, and lets the user unlink it", () => {
    const { s, session, why, away, later, would } = setup();
    const link = session();
    s.links.setSnapshot(link.id, { status: "busy", inApp: false });
    later(5);
    expect(why()).toEqual({ about: "working", reason: "its Codex session on bridge is still working" });
    away.add("bridge-1");
    expect(why()).toEqual({
      about: "unsure",
      reason: "its Codex session on bridge is still working, as far as the board knows: bridge is offline",
      linkId: link.id,
    });
    expect(would()).toBe(false);
  });

  it("is served for the panel", async () => {
    const { s, task, request } = setup();
    asOwner(() => s.sail.setPaused(true));
    const answer = await request(`/api/tasks/${task.id}/not-starting`);
    expect(await answer.json()).toEqual({
      notStarting: { about: "sail", reason: "Sail is paused", setting: "pause_sail" },
    });
  });
});
