import type { Machine } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { placementOf, type RunOnTask } from "~/components/task/runOn.logic";
import { cloudThreadHint } from "./cloudRunner.logic";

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
  return cloudThreadHint(t, placementOf(t, on, machines), on, machines);
};

describe("cloudThreadHint", () => {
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

  it("names the machine a Planned task waits for", () => {
    expect(hint({ runOn: "m1" })).toContain("pick engine under Run on");
  });

  it("asks for the repository a machine would clone", () => {
    expect(hint({}, { on: { workspaceRoot: null, repository: null, runOn: null } })).toContain("repository");
  });
});
