import type { Machine, MachineProjectT3 } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  firstPlanMachine,
  noPlanMachine,
  planLinkedLine,
  planMachineOptions,
  planStartOff,
  type PlanMachineFacts,
} from "./planLaunch.logic";

const app = { title: "App", workspaceRoot: null, runOn: "bridge", repository: "github.com/acme/app", onMachine: null };

const machine = (id: string, over: Partial<Machine> = {}) =>
  ({
    id,
    name: id,
    prefix: id[0]!.toUpperCase(),
    connection: "connected",
    lastSeenAt: null,
    platform: "linux",
    readiness: [],
    t3: { state: "connected" },
    plansSeveralTasks: true,
    ...over,
  }) as unknown as Machine;

const facts = (machines: Machine[], over: Partial<PlanMachineFacts> = {}): PlanMachineFacts => ({
  machines,
  checkoutOf: () => ({ state: "ready", path: "/code/app" }),
  loading: () => false,
  t3Of: () => ({ state: "in-t3" }) as MachineProjectT3,
  t3Loading: () => false,
  ...over,
});

describe("the machine a planning session for several tasks starts on", () => {
  it("is the project's own when it can start one, else the first that can, and only once each is known", () => {
    const start = (f: PlanMachineFacts) => firstPlanMachine(planMachineOptions(app, f, "t3-code"), app.runOn);
    const [engine, bridge] = [machine("engine"), machine("bridge")];
    expect(start(facts([engine, bridge]))).toBe("bridge");
    expect(start(facts([engine, machine("bridge", { connection: "unreachable" })]))).toBe("engine");
    expect(start(facts([engine, bridge], { t3Loading: (id) => id === "bridge" }))).toBeNull();
    const notInT3 = facts([engine, bridge], {
      t3Of: (id) => ({ state: id === "bridge" ? "not-in-t3" : "in-t3" }) as MachineProjectT3,
    });
    expect(start(notInT3)).toBe("engine");
  });

  it("can't be one without the folder, the CLI or the version for it, and each says why", () => {
    const noCodex = machine("engine", { readiness: [{ id: "cli:codex", state: "missing" }] as never });
    const f = facts([noCodex, machine("bridge", { plansSeveralTasks: false }), machine("shuttle")], {
      checkoutOf: (id) =>
        id === "shuttle" ? { state: "not-set-up", path: null } : { state: "ready", path: "/code/app" },
    });
    expect(planMachineOptions(app, f, "codex").map((o) => [o.value, o.disabled, o.detail])).toEqual([
      ["engine", true, "codex isn't installed on engine"],
      ["bridge", true, "Needs an update"],
      ["shuttle", true, "Not set up"],
    ]);
    // The project's own machine says it best, named when its reason doesn't.
    expect(planStartOff(app, f, "codex")).toBe("bridge: Needs an update");
    expect(planStartOff({ ...app, runOn: null }, f, "codex")).toBe("codex isn't installed on engine");
    expect(planStartOff(app, f, "claude-code")).toBeNull();
    // A folder project's is the one with the folder, never another that only says the folder isn't there.
    const folderOnly = { ...app, runOn: null, repository: null, onMachine: { machineId: "engine" } as never };
    const old = facts([machine("bridge"), machine("engine", { plansSeveralTasks: false })]);
    expect(planStartOff(folderOnly, old, "codex")).toBe("engine: Needs an update");
  });
});

describe("why no planning session can start anywhere", () => {
  it("says the first thing to do about it", () => {
    expect(noPlanMachine(app, facts([machine("engine")]))).toBeNull();
    expect(noPlanMachine(app, facts([]))).toBe("Connect a machine first");
    const nowhere = facts([machine("engine")], { checkoutOf: () => ({ state: "not-set-up", path: null }) });
    expect(noPlanMachine(app, nowhere)).toContain("Choose the project's folder");
    // The General lane: no folder and no repository, so no machine says it lacks it.
    const general = { ...app, runOn: null, repository: null };
    const unknown = { checkoutOf: () => undefined };
    expect(noPlanMachine(general, facts([machine("engine")], unknown))).toBe("Give the project its repository first");
    expect(noPlanMachine(general, facts([], unknown))).toBe("Connect a machine first");
    const folderOnly = { ...app, repository: null, onMachine: { machineId: "engine" } as never };
    expect(
      noPlanMachine(folderOnly, facts([machine("engine", { connection: "unreachable" }), machine("bridge")])),
    ).toBe("engine, where its folder is, can't be reached");
  });
});

describe("what a started planning session is linked to", () => {
  it("names the tasks it is linked to and those it couldn't be", () => {
    const tasks = [{ number: 3 }, { number: 4 }, { number: 7 }];
    expect(planLinkedLine(tasks, [], null)).toBe("#3, #4 and #7 are linked to it.");
    expect(planLinkedLine(tasks, ["#3", "#4"], "claude-code")).toBe(
      "#7 is linked to it. It couldn't be linked to #3, #4.",
    );
    expect(planLinkedLine(tasks, [], "codex")).toBe("It links itself to #3, #4 and #7 once Codex starts.");
  });
});
