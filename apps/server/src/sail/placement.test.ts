import { machineWait } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { machineWorkWait } from "../fleet/cortex/workWait.ts";
import { createTestHarness } from "../test/harness.ts";
import { mergeEpicPrs } from "./automations/mergeEpicPrs.ts";
import { reviewPrs } from "./automations/reviewPrs.ts";
import { startPlanned } from "./automations/startPlanned.ts";
import { taskSessions } from "./automations/taskSessions.ts";
import { cloudPlacement } from "./placement.ts";
import type { Candidate } from "./types.ts";

// What a cloud server runs itself and sends to a machine (ADR 0044): Review PRs only for other people's PRs.

const ENGINE = { id: "engine", name: "engine" };

function setup() {
  const s = createTestHarness().services;
  const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = s.tasks.create({ projectId: project.id, title: "Ship it" });
  const sent: string[] = [];
  const placement = cloudPlacement(() => true, {
    services: () => s,
    workMachine: ({ automation }) => (sent.push(automation), { machine: ENGINE, wait: null }),
    taskWorkMachine: () => ({ machine: ENGINE, wait: null }),
  });
  return { placement, project, task, sent };
}

describe("Review PRs on a cloud server", () => {
  it("reviews a task's own PR where the task runs, hands its reviews over, and reviews other people's PRs", () => {
    const { placement, project, task, sent } = setup();
    expect(placement.runsHere?.(reviewPrs)).toBe(true);
    const review: Candidate = {
      dedupeKey: "review:pr",
      summary: "review PR #3",
      taskId: task.id,
    };
    // Cortex's own Sail reviews a task's PR, on the task's machine (ADR 0042); a hand-off starts no agent there.
    const handoff: Candidate = {
      dedupeKey: "review:handoff:pr",
      summary: "hand over 2 reviews of PR #3",
      taskId: task.id,
      startsNoAgent: true,
      data: { kind: "review_handoff" },
    };
    expect(placement.owns(review, reviewPrs)).toBe(true);
    expect(placement.sendsTo?.(review, reviewPrs)).toEqual(ENGINE);
    expect(placement.owns(handoff, reviewPrs)).toBe(true);
    expect(placement.sendsTo?.(handoff, reviewPrs)).toBeNull();

    const theirs: Candidate = { dedupeKey: "review:repo:pr", summary: "review PR #4", projectId: project.id };
    expect(placement.owns(theirs, reviewPrs)).toBe(true);
    expect(placement.sendsTo?.(theirs, reviewPrs)).toEqual(ENGINE);
    expect(sent).toEqual([reviewPrs.key]);
  });
});

describe("a task on a machine that Cortex's update holds back", () => {
  it("gets no work without an agent either, where none is signed in", () => {
    const s = createTestHarness().services;
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const waitOf = (heldForUpdate: boolean) =>
      machineWorkWait(
        s,
        {
          can: () => true,
          waitFor: (_id, of, inUse) =>
            machineWait(
              {
                name: "engine",
                connection: "connected",
                logins: [{ name: "claude", state: "logged-out", detail: null }],
                t3: null,
                readiness: null,
                runsSail: true,
                projectsSetUp: [project.id],
                heldForUpdate,
              },
              of,
              inUse ?? ["claude-code"],
            ),
        },
        ENGINE.id,
        project.id,
        false,
      );
    expect(waitOf(false)).toBeNull();
    expect(waitOf(true)?.reason).toBe("updating");
  });

  it("gets no run that starts something there, until the machine is let go", () => {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = s.tasks.create({ projectId: project.id, title: "Ship it" });
    const machine = s.fleet.add({
      instanceId: "engine-1",
      name: "engine",
      routes: [{ kind: "socket", deviceId: "d" }],
    });
    createRepos(h.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
    const placement = cloudPlacement(() => true, {
      services: () => s,
      workMachine: () => ({ machine: ENGINE, wait: null }),
      taskWorkMachine: () => ({ machine: ENGINE, wait: null }),
    });
    const review: Candidate = { dedupeKey: "a", summary: "review", taskId: task.id };
    const nothing: Candidate = { dedupeKey: "b", summary: "hand over", taskId: task.id, startsNoAgent: true };
    const held = vi.spyOn(s.fleet, "heldForUpdate").mockImplementation((id) => id === machine.id);
    expect(placement.owns(review, reviewPrs)).toBe(false);
    expect(placement.owns(nothing, reviewPrs)).toBe(true);
    held.mockReturnValue(false);
    expect(placement.owns(review, reviewPrs)).toBe(true);
  });

  it("gets nothing that Cortex makes itself either, while that waits to stop", () => {
    const s = createTestHarness().services;
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = s.tasks.create({ projectId: project.id, title: "Ship it" });
    let selfHeld = true;
    const placement = cloudPlacement(() => true, {
      services: () => s,
      workMachine: () => ({ machine: ENGINE, wait: null }),
      taskWorkMachine: () => ({ machine: ENGINE, wait: null }),
      selfHeld: () => selfHeld,
    });
    const merge: Candidate = { dedupeKey: "a", summary: "merge", taskId: task.id };
    const nothing: Candidate = { dedupeKey: "b", summary: "hand over", taskId: task.id, startsNoAgent: true };
    const review: Candidate = { dedupeKey: "c", summary: "review", taskId: task.id };
    const owned = () => [
      placement.owns(merge, mergeEpicPrs),
      placement.owns(nothing, reviewPrs),
      // On another machine, which goes on.
      placement.owns(review, reviewPrs),
    ];
    expect(owned()).toEqual([false, false, true]);
    selfHeld = false;
    expect(owned()).toEqual([true, true, true]);
  });

  it("still starts tasks on the other machines while Cortex's own computer is held", () => {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const [own, other] = ["own", "other"].map((name) =>
      s.fleet.add({ instanceId: `${name}-1`, name, routes: [{ kind: "socket", deviceId: name }] }),
    );
    const heldBy = (machineId: string) => {
      const task = s.tasks.create({ projectId: project.id, title: "Ship it" });
      createRepos(h.db).holds.insert({ taskId: task.id, machineId, heldAt: new Date().toISOString() });
      return task.id;
    };
    const onOwn = heldBy(own!.id);
    const onOther = heldBy(other!.id);
    // Not handed over yet: `canTake` says whether its machine can take it, which the held one can't.
    const setToOwn = s.tasks.create({ projectId: project.id, title: "Next" }).id;
    const setToOther = s.tasks.create({ projectId: project.id, title: "Next" }).id;
    vi.spyOn(s.fleet, "heldForUpdate").mockImplementation((id) => id === own!.id);
    const placement = cloudPlacement((taskId) => taskId === setToOther, {
      services: () => s,
      workMachine: () => ({ machine: ENGINE, wait: null }),
      taskWorkMachine: () => ({ machine: ENGINE, wait: null }),
      selfHeld: () => true,
    });
    for (const automation of [startPlanned, taskSessions]) {
      const owned = [onOther, setToOther, onOwn, setToOwn].map((taskId) =>
        placement.owns({ dedupeKey: taskId, summary: "start", taskId, startsNoAgent: true }, automation),
      );
      expect({ [automation.key]: owned }).toEqual({ [automation.key]: [true, true, false, false] });
    }
  });
});
