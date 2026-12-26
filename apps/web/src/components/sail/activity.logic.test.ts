import {
  SAIL_AUTO_ARCHIVE,
  SAIL_FIX_PRS,
  SAIL_IMPROVE,
  SAIL_MERGE_EPIC_PRS,
  SAIL_ORCHESTRATE,
  SAIL_RECURRING,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  SAIL_TASK_SESSIONS,
  SAIL_UNSTICK,
  type SailActiveRun,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  ACTIVITY_MIN_MS,
  activitiesText,
  activityRows,
  nextHeld,
  pillActivity,
  runElapsed,
  sailActivities,
  type ActivityTask,
  type PillActivity,
} from "./activity.logic";

const task = (number: number, over: Partial<ActivityTask> = {}): ActivityTask => ({
  id: `t${number}`,
  number,
  title: `Task ${number}`,
  status: "review",
  kind: "task",
  ...over,
});

const tasks = [
  task(1, { status: "planned" }),
  task(2, { status: "planned" }),
  task(3, { status: "in_progress" }),
  task(4),
  task(5, { kind: "epic" }),
  task(6, { kind: "epic" }),
  task(7, { numberPrefix: "E" }),
];

const catalogue = [
  { key: SAIL_START_PLANNED, title: "Start planned tasks" },
  { key: SAIL_REVIEW_PRS, title: "Review PRs" },
  { key: SAIL_IMPROVE, title: "Dream" },
  { key: SAIL_RECURRING, title: "Recurring tasks" },
  { key: "custom:a", title: "Flaky test report" },
  { key: "custom:b", title: "Release notes" },
];

let nextId = 0;
const run = (automation: string, taskId: string | null = null, over: Partial<SailActiveRun> = {}): SailActiveRun => ({
  id: `r${nextId++}`,
  automation,
  taskId,
  projectId: "p1",
  status: "running",
  summary: "",
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:10.000Z",
  runner: null,
  checksOnly: false,
  epicId: null,
  ...over,
});

const texts = (...runs: SailActiveRun[]) => sailActivities(runs, tasks, catalogue).map((a) => a.text);

describe("sailActivities", () => {
  it.each([
    [SAIL_START_PLANNED, ["t1"], "Starting #1"],
    [SAIL_START_PLANNED, ["t1", "t2"], "Starting 2 tasks"],
    [SAIL_START_PLANNED, ["t3"], "Working on #3"],
    [SAIL_START_PLANNED, ["t3", "t4"], "Working on 2 tasks"],
    [SAIL_TASK_SESSIONS, ["t3"], "Starting a session on #3"],
    [SAIL_TASK_SESSIONS, ["t3", "t4"], "Starting 2 sessions"],
    [SAIL_REVIEW_PRS, ["t4"], "Reviewing #4's PR"],
    [SAIL_REVIEW_PRS, ["t3", "t4"], "Reviewing 2 PRs"],
    [SAIL_FIX_PRS, ["t7"], "Fixing #E7's PR"],
    [SAIL_FIX_PRS, ["t3", "t4"], "Fixing 2 PRs"],
    [SAIL_MERGE_EPIC_PRS, ["t4"], "Merging #4's PR"],
    [SAIL_MERGE_EPIC_PRS, ["t3", "t4"], "Merging 2 PRs"],
    [SAIL_MERGE_EPIC_PRS, ["t5"], "Updating epic #5's PR"],
    [SAIL_MERGE_EPIC_PRS, ["t5", "t6"], "Updating 2 epics' PRs"],
    [SAIL_AUTO_ARCHIVE, ["t4"], "Archiving #4"],
    [SAIL_AUTO_ARCHIVE, ["t3", "t4"], "Archiving 2 tasks"],
    [SAIL_ORCHESTRATE, [null], "Looking over tasks"],
    ["custom:a", [null], "Running Flaky test report"],
    ["custom:a", ["t3", "t4"], "Running Flaky test report"],
    ["custom:gone", [null], "Running a custom automation"],
    [SAIL_IMPROVE, [null], "Dreaming"],
    [SAIL_RECURRING, [null], "Running Recurring tasks"],
    [SAIL_UNSTICK, ["t3"], "Running Remind me about stuck tasks"],
  ])("words %s on %j as %s", (automation, ids, text) => {
    expect(texts(...ids.map((id) => run(automation, id)))).toEqual([text]);
  });

  it("counts different custom automations, and names each one that has no wording of its own", () => {
    expect(texts(run("custom:a"), run("custom:b"))).toEqual(["Running 2 automations"]);
    expect(texts(run(SAIL_IMPROVE), run(SAIL_RECURRING))).toEqual(["Dreaming", "Running Recurring tasks"]);
    // One on each machine is still one thing going on, after the short work that would be missed behind it.
    expect(texts(run(SAIL_IMPROVE), run(SAIL_IMPROVE), run(SAIL_AUTO_ARCHIVE, "t4"))).toEqual([
      "Archiving #4",
      "Dreaming",
    ]);
  });

  it("says Starting while the run is queued, even once the task has left Planned", () => {
    expect(texts(run(SAIL_START_PLANNED, "t3", { status: "queued", startedAt: null }))).toEqual(["Starting #3"]);
  });

  it("says Working on once a session's headless agent runs, and Starting until then", () => {
    const headless = { runner: "headless" };
    expect(texts(run(SAIL_TASK_SESSIONS, "t3", headless))).toEqual(["Working on #3"]);
    expect(texts(run(SAIL_TASK_SESSIONS, "t3", { ...headless, status: "queued" }))).toEqual([
      "Starting a session on #3",
    ]);
    expect(texts(run(SAIL_TASK_SESSIONS, "t3", headless), run(SAIL_REVIEW_PRS, "t4"))).toEqual([
      "Reviewing #4's PR",
      "Working on #3",
    ]);
  });

  it("says Checking for a run that only looks at a PR or records something about it", () => {
    const check = { checksOnly: true };
    for (const automation of [SAIL_MERGE_EPIC_PRS, SAIL_FIX_PRS, SAIL_REVIEW_PRS]) {
      expect(texts(run(automation, "t4", check))).toEqual(["Checking #4's PR"]);
    }
    expect(texts(run(SAIL_MERGE_EPIC_PRS, "t3", check), run(SAIL_FIX_PRS, "t4", check))).toEqual(["Checking 2 PRs"]);
    expect(texts(run(SAIL_REVIEW_PRS, null, check))).toEqual(["Checking PRs"]);
  });

  it("counts several reviewers on one task as one PR", () => {
    expect(texts(run(SAIL_REVIEW_PRS, "t4"), run(SAIL_REVIEW_PRS, "t4"))).toEqual(["Reviewing #4's PR"]);
  });

  it("tells other people's PRs apart by the PR their summary names", () => {
    const review = (pr: string) => run(SAIL_REVIEW_PRS, null, { summary: `review ${pr} by someone at abc1234` });
    expect(texts(review("acme/shop#12"))).toEqual(["Reviewing a PR"]);
    expect(texts(review("acme/shop#12"), review("acme/shop#12"))).toEqual(["Reviewing a PR"]);
    expect(texts(review("acme/shop#12"), review("acme/shop#13"))).toEqual(["Reviewing 2 PRs"]);
    expect(texts(review("acme/shop#12"), run(SAIL_REVIEW_PRS, "t4"))).toEqual(["Reviewing 2 PRs"]);
  });

  it("goes without a number for a task the board doesn't show", () => {
    expect(texts(run(SAIL_AUTO_ARCHIVE, "gone"))).toEqual(["Archiving a task"]);
    expect(texts(run(SAIL_MERGE_EPIC_PRS, "gone"))).toEqual(["Merging a PR"]);
  });

  it("orders the kinds the same way whatever order the runs came in", () => {
    const runs = [
      run(SAIL_AUTO_ARCHIVE, "t4"),
      run(SAIL_ORCHESTRATE),
      run("custom:a"),
      run(SAIL_START_PLANNED, "t3"),
      run(SAIL_REVIEW_PRS, "t4"),
      run(SAIL_FIX_PRS, "t4"),
      run(SAIL_START_PLANNED, "t1"),
      run(SAIL_TASK_SESSIONS, "t2"),
      run(SAIL_FIX_PRS, "t7", { checksOnly: true }),
      run(SAIL_MERGE_EPIC_PRS, "t4"),
    ];
    const order = [
      "Merging #4's PR",
      "Starting #1",
      "Starting a session on #2",
      "Fixing #4's PR",
      "Reviewing #4's PR",
      "Working on #3",
      "Running Flaky test report",
      "Looking over tasks",
      "Checking #E7's PR",
      "Archiving #4",
    ];
    expect(texts(...runs)).toEqual(order);
    expect(texts(...runs.toReversed())).toEqual(order);
  });
});

describe("pillActivity", () => {
  const of = (...runs: SailActiveRun[]) => pillActivity(sailActivities(runs, tasks, catalogue));

  it("is null with no runs, and has no others when every run is on the main activity", () => {
    expect(of()).toBeNull();
    expect(of(run(SAIL_REVIEW_PRS, "t3"), run(SAIL_REVIEW_PRS, "t4"))).toMatchObject({ others: 0 });
  });

  it("counts the runs on anything else and lists every activity", () => {
    expect(
      of(run(SAIL_REVIEW_PRS, "t3"), run(SAIL_REVIEW_PRS, "t4"), run(SAIL_ORCHESTRATE), run(SAIL_FIX_PRS, "t4")),
    ).toEqual({
      text: "Fixing #4's PR",
      others: 3,
      all: "Fixing #4's PR · Reviewing 2 PRs · Looking over tasks",
    });
  });
});

describe("nextHeld", () => {
  const activity = (text: string, others = 0): PillActivity => ({ text, others, all: text });
  const merging = { activity: activity("Merging #4's PR"), since: 1_000 };

  it("shows the first activity at once", () => {
    const next = activity("Starting #1");
    expect(nextHeld({ activity: null, since: 0 }, next, 500)).toEqual({
      held: { activity: next, since: 500 },
      waitMs: 0,
    });
  });

  it("keeps an activity for its minimum time before another, or before going idle", () => {
    const next = activity("Starting #1");
    const until = 1_000 + ACTIVITY_MIN_MS;
    expect(nextHeld(merging, next, 1_300)).toEqual({
      held: { activity: next, since: until },
      waitMs: ACTIVITY_MIN_MS - 300,
    });
    expect(nextHeld(merging, null, 1_300)).toMatchObject({ held: { activity: null }, waitMs: ACTIVITY_MIN_MS - 300 });
  });

  it("switches at once when the minimum time has passed", () => {
    expect(nextHeld(merging, null, 9_000)).toEqual({ held: { activity: null, since: 9_000 }, waitMs: 0 });
  });

  it("updates the count at once and keeps the time the activity was first shown", () => {
    const next = activity("Merging #4's PR", 2);
    expect(nextHeld(merging, next, 1_300)).toEqual({ held: { activity: next, since: 1_000 }, waitMs: 0 });
  });

  it("has nothing to do when it already shows the activity", () => {
    expect(nextHeld(merging, activity("Merging #4's PR"), 1_300)).toBeNull();
    expect(nextHeld({ activity: null, since: 0 }, null, 1_300)).toBeNull();
  });
});

describe("activityRows", () => {
  it("has a row per run in the activities' order, with its own text, title and automation", () => {
    const runs = [run("custom:a"), run(SAIL_REVIEW_PRS, "t3"), run(SAIL_REVIEW_PRS, "t4"), run(SAIL_IMPROVE)];
    const rows = activityRows(sailActivities(runs, tasks, catalogue), tasks, catalogue);
    expect(rows.map(({ text, detail }) => [text, detail])).toEqual([
      ["Reviewing #3's PR", "Task 3 · Review PRs"],
      ["Reviewing #4's PR", "Task 4 · Review PRs"],
      ["Running Flaky test report", "Custom automation"],
      ["Dreaming", "Dream"],
    ]);
  });
});

describe("runElapsed", () => {
  const now = new Date("2026-01-01T00:03:30.900Z");
  it("counts from the start, or says queued", () => {
    expect(runElapsed(run("custom:a"), now)).toBe("3:20");
    expect(runElapsed(run("custom:a", null, { status: "queued", startedAt: null }), now)).toBe("queued");
  });
  it("never goes below zero", () => {
    expect(runElapsed(run("custom:a", null, { startedAt: "2026-01-01T00:04:00.000Z" }), now)).toBe("0:00");
  });
});

describe("activitiesText", () => {
  it("joins the activities", () => {
    expect(activitiesText(sailActivities([run(SAIL_ORCHESTRATE), run("custom:a")], tasks, catalogue))).toBe(
      "Running Flaky test report · Looking over tasks",
    );
  });
});
