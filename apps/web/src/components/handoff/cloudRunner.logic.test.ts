import { customHandoffsFor, type CustomHandoff, type Machine } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { RunOnTask } from "~/components/task/runOn.logic";
import { cloudThreadHint, customHandoffStarts } from "./cloudRunner.logic";

const task = (over: Partial<RunOnTask> = {}): RunOnTask => ({
  kind: "task",
  manual: false,
  archivedAt: null,
  status: "planned",
  runOn: null,
  hold: null,
  ...over,
});
const machine = {
  id: "m1",
  name: "engine",
  prefix: "E",
  connection: "connected",
  lastSeenAt: null,
} satisfies Partial<Machine>;
const project = { workspaceRoot: null, repository: "github.com/acme/app", runOn: null };
const hint = (
  over: Partial<RunOnTask> = {},
  {
    machines = [machine],
    on = project,
  }: {
    machines?: (typeof machine)[];
    on?: typeof project | { workspaceRoot: null; repository: null; runOn: null };
  } = {},
) => {
  const t = task(over);
  return cloudThreadHint(t, on, machines);
};

describe("cloudThreadHint", () => {
  it("says why no machine can take a task on Any machine now", () => {
    const none = { machineId: null, reason: "engine is offline", skipped: [] };
    expect(cloudThreadHint(task(), project, [machine], none)).toBe(
      "Needs a runner: no machine can take it now (engine is offline)",
    );
  });

  it("asks for a machine when none is connected, whatever the task is", () => {
    for (const over of [{}, { status: "backlog" }, { status: "in_progress" }, { kind: "epic" }] as const) {
      expect(hint(over, { machines: [] })).toContain("connect a machine");
    }
  });

  it("never says one is missing when one is connected", () => {
    for (const over of [{}, { status: "backlog" }, { status: "in_progress" }, { kind: "epic" }] as const) {
      expect(hint(over)).not.toContain("connect a machine");
    }
  });

  it("says where to choose it, and only where it can be chosen", () => {
    expect(hint()).toContain("under Run on");
    expect(hint({ status: "backlog" })).toContain("under Run on");
    // The choice is locked once the task has started.
    expect(hint({ status: "in_progress" })).toContain("back to Planned");
    expect(hint({ kind: "epic" })).toContain("epic");
  });

  it("asks for the repository a machine would clone", () => {
    expect(hint({}, { on: { workspaceRoot: null, repository: null, runOn: null } })).toContain("repository");
  });
});

describe("customHandoffStarts", () => {
  const handoff = (target: CustomHandoff["target"]): CustomHandoff => ({
    id: target,
    name: target,
    prompt: "{{task}}",
    target,
    skipDialog: true,
    model: "inherit",
    workspace: "new_worktree",
    projectIds: null,
  });
  const offered = (over: Partial<Parameters<typeof customHandoffStarts>[0]>) =>
    customHandoffsFor(
      { projectId: "p1" },
      [handoff("t3-code"), handoff("codex")],
      customHandoffStarts({ inCloud: true, canStartT3: false, heldT3: null, clis: [], ...over }),
    ).map((h) => h.id);

  it("offers the T3 Code ones in the cloud once the task's machine can start a thread", () => {
    expect(offered({ heldT3: { enabled: true } })).toEqual(["t3-code"]);
  });

  it("offers none in the cloud without a machine, or while its T3 Code can't start one", () => {
    expect(offered({})).toEqual([]);
    expect(offered({ heldT3: { enabled: false } })).toEqual([]);
  });

  it("goes by the board's own T3 Code and CLIs on a computer", () => {
    expect(offered({ inCloud: false, canStartT3: true, clis: ["codex"] })).toEqual(["t3-code", "codex"]);
    expect(offered({ inCloud: false, heldT3: { enabled: true } })).toEqual([]);
  });
});
