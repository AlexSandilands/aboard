import type { MachineCapability, MachineWait } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { Services } from "../../services/types.ts";
import { operationMachine, pickForOperation, type OperationFleet } from "./operationMachine.ts";

// Picking the machine for a task-less operation (a checklist proposal, an import, a base-merge check): Any machine's
// rules, with the operation's own need on top.

interface FakeMachine {
  id: string;
  name: string;
  wait?: MachineWait | null;
  /** Capabilities it said it lacks. */
  lacks?: MachineCapability[];
  /** Projects it has no checkout of. */
  notSetUp?: string[];
  alwaysOn?: boolean;
}

function world(machines: FakeMachine[]) {
  const byId = new Map(machines.map((m) => [m.id, m]));
  const services = {
    fleet: {
      list: () => machines.map(({ id, name }) => ({ id, name })),
      get: (id: string) => ({ id, name: byId.get(id)!.name }),
      takesWork: () => "yes",
      alwaysOn: (id: string) => byId.get(id)!.alwaysOn ?? true,
    },
    projects: {
      get: (id: string) => ({ id, title: `Project ${id}`, repository: "github.com/acme/app", onMachine: null }),
    },
  } as unknown as Services;
  const fleet: OperationFleet = {
    waitFor: (id, project) => {
      const m = byId.get(id)!;
      if (m.wait) return m.wait;
      if (project && m.notSetUp?.includes(project.id)) {
        return { reason: "not-set-up", detail: `${project.title} isn't set up on ${m.name}` };
      }
      return null;
    },
    can: (id, capability) => !byId.get(id)!.lacks?.includes(capability),
    reading: () => null,
  };
  return { services, fleet };
}

describe("pickForOperation", () => {
  it("picks a connected machine with the project's checkout", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha", notSetUp: ["p1"] },
      { id: "b", name: "beta" },
    ]);
    expect(pickForOperation(services, fleet, { projectId: "p1" })).toMatchObject({ machineId: "b", name: "beta" });
  });

  it("takes the preferred machine whenever it can, over a better pick", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha" },
      { id: "b", name: "beta", alwaysOn: false },
    ]);
    expect(pickForOperation(services, fleet, { prefer: "b" })).toMatchObject({ machineId: "b" });
  });

  it("falls back to the pick when the preferred machine is offline", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha" },
      { id: "b", name: "beta", wait: { reason: "offline", detail: "beta is offline" } },
    ]);
    expect(pickForOperation(services, fleet, { prefer: "b" })).toMatchObject({ machineId: "a" });
  });

  it("passes over a machine that lacks the capability or task-less jobs", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha", lacks: ["tasklessJobs"] },
      { id: "b", name: "beta", lacks: ["checkouts"] },
      { id: "c", name: "gamma" },
    ]);
    expect(pickForOperation(services, fleet, { capability: "checkouts" })).toMatchObject({ machineId: "c" });
  });

  it("throws CONFLICT naming why none can", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha", wait: { reason: "offline", detail: "alpha is offline" } },
      { id: "b", name: "beta", lacks: ["tasklessJobs"] },
      { id: "c", name: "gamma", notSetUp: ["p1"] },
    ]);
    expect(() => operationMachine(services, fleet, { projectId: "p1" })).toThrow(
      "No machine can do this now: alpha is offline; beta needs an update first; Project p1 isn't set up on gamma.",
    );
  });

  it("says so when the board has no machine", () => {
    const { services, fleet } = world([]);
    expect(() => operationMachine(services, fleet, {})).toThrow(/no machine works for this board yet/);
  });
});
