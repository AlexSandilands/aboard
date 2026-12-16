import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { reviewPrs } from "./automations/reviewPrs.ts";
import { boardPlacement, cloudPlacement } from "./placement.ts";
import type { Candidate } from "./types.ts";

// What a cloud server runs itself and sends to a machine (ADR 0044): Review PRs only for other people's PRs.

const ENGINE = { id: "engine", name: "engine" };

function setup() {
  const s = createTestHarness().services;
  const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = s.tasks.create({ projectId: project.id, title: "Ship it" });
  const sent: string[] = [];
  const placement = cloudPlacement(
    boardPlacement(
      () => s,
      () => true,
    ),
    () => true,
    {
      services: () => s,
      workMachine: ({ automation }) => (sent.push(automation), { machine: ENGINE, wait: null }),
      taskWorkMachine: () => ({ machine: ENGINE, wait: null }),
    },
  );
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
