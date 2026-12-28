import { randomUUID } from "node:crypto";
import type { MachineTrust } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { createMachineToolCaller } from "./server.ts";

// What an agent on a machine reads when its calls are passed on by the machine's runner (ADR 0042), at each level of
// trust the owner gave the machine (ADR 0046).

const repository = "github.com/acme/app";
const phases = [{ title: "Build", steps: [{ title: "Write it" }] }];

function setup(opts: { local?: boolean; ownRunner?: string } = {}) {
  const base = createTestHarness().config.signIn!;
  const h = createTestHarness({
    role: "cortex",
    ...(opts.local ? { signIn: { ...base, provider: { kind: "local" as const } } } : {}),
    ...(opts.ownRunner
      ? {
          integrations: {
            cortexOwnRunner: () => opts.ownRunner!,
            // The credential this computer's runner's connection file names: the machine's with its instance id.
            cortexOwnRunnerDevice: () =>
              h.services.fleet.byInstance(opts.ownRunner!)?.routes.find((r) => r.kind === "socket")?.deviceId ?? null,
          },
        }
      : {}),
  });
  h.services.projects.create({ title: "App", repository });
  const caller = createMachineToolCaller(h.app, h);
  const machine = (trust: MachineTrust | null, instanceId = randomUUID()) => {
    const { device } = h.services.devices.add({
      kind: "runner",
      name: `engine-${instanceId.slice(0, 4)}`,
    });
    const record = h.services.fleet.add({
      instanceId,
      name: device.name,
      routes: [{ kind: "socket", deviceId: device.id }],
    });
    if (trust) h.services.machineTrust.set(record.id, trust);
    return {
      ...record,
      call: async (name: string, args: Record<string, unknown>) => {
        const { text, isError } = await caller({ name, arguments: args, actor: "claude" }, record.id);
        return { text, isError: isError ?? false };
      },
    };
  };
  return { h, machine };
}

describe("an agent on a machine the owner trusts", () => {
  it("on Ask: its task waits for the owner, and it is told how they approve", async () => {
    const { machine } = setup();
    const made = await machine(null).call("create_task", {
      repository,
      title: "Work",
      phases,
    });
    expect(made.text).toContain("Approval: needed.");
    expect(made.text).toContain("by turning Sail on for it, moving it to Planned or starting it");
  });

  it("on Ask: is refused a start until the owner turns Sail on, then reads how they approved it", async () => {
    const { h, machine } = setup();
    const engine = machine(null);
    await engine.call("create_task", { repository, title: "Work", phases });
    const id = h.services.tasks.resolveId("#1");
    expect(() => h.services.approvals.assertApproved(id)).toThrow(
      "by turning Sail on for it, moving it to Planned or starting it on the board",
    );
    const seen = h.services.tasks.detail(id).gate!.version!;
    asOwner(() => h.services.tasks.update(id, { sail: true, approving: seen }, "user"));
    const read = await engine.call("get_task", { task: "#1" });
    expect(read.text).toContain("Approval: approved by the user, turning Sail on");
  });

  it("on Ask: its flag, its move and a flag again approve nothing, even with the version passed along", async () => {
    const { h, machine } = setup();
    const engine = machine(null);
    const added = await engine.call("add_to_backlog", { repository, title: "Work", sail: "on" });
    expect(added.text).toContain("once it is planned, tell them to say yes in the list");
    const id = h.services.tasks.resolveId("#1");
    const needed = () => h.services.tasks.summary(id).gate!.needed;
    await engine.call("set_plan", { task: "#1", phases });
    const approving = h.services.tasks.summary(id).gate!.version;
    for (const [tool, args] of [
      ["move_task", { status: "planned", approving }],
      ["update_task", { sail: "on", approving }],
      ["update_task", { sail: "off" }],
      ["update_task", { sail: "on", approving }],
    ] as const) {
      await engine.call(tool, { task: "#1", ...args });
      expect([tool, needed()]).toEqual([tool, true]);
    }
    expect(h.services.tasks.summary(id)).toMatchObject({ status: "planned", sail: true });
  });

  it("on Ask: flagging a planned task points the user at the list where they say yes to all of them", async () => {
    const { h, machine } = setup();
    const engine = machine(null);
    const list = 'It is in the list "Start these tasks?" with every other task that waits like it';
    const made = await engine.call("create_task", { repository, title: "Work", phases, sail: "on" });
    expect(made.text).toContain(list);
    expect(made.text).toContain("from the top of Needs attention");
    await engine.call("create_task", { repository, title: "More work", phases });
    const flagged = await engine.call("update_task", { task: "#2", sail: "on" });
    expect(flagged.text).toContain(list);
    const id = h.services.tasks.resolveId("#2");
    const seen = h.services.tasks.summary(id).gate!.version!;
    asOwner(() => h.services.tasks.update(id, { sail: true, approving: seen }, "user"));
    expect((await engine.call("get_task", { task: "#2" })).text).not.toContain(list);
  });

  it("on Trusted: its task is approved in Backlog, and it can't move it to Planned", async () => {
    const { machine } = setup();
    const engine = machine("trusted");
    const made = await engine.call("create_task", {
      repository,
      title: "Work",
      phases,
    });
    expect(made.text).toContain("[Backlog]");
    expect(made.text).toContain(`Approval: approved because the user trusts ${engine.name}`);
    expect(made.text).toContain(
      `Tasks from ${engine.name} go to Backlog, and the user moves one to Planned when they want it done`,
    );
    const moved = await engine.call("move_task", {
      task: "#1",
      status: "planned",
    });
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain(`Tasks from ${engine.name} go to Backlog, and the user moves them to Planned`);
  });

  it("on Full trust: its task is approved where it would go, with Sail off unless it says so", async () => {
    const { h, machine } = setup();
    const engine = machine("full");
    const made = await engine.call("create_task", {
      repository,
      title: "Work",
      phases,
    });
    expect(made.text).toContain("[Planned]");
    expect(made.text).toContain(
      `Approval: approved because the user let tasks from ${engine.name} start by themselves`,
    );
    expect(made.text).toContain("turn Sail on only when the user told you to");
    expect(h.services.tasks.summary(h.services.tasks.resolveId("#1")).sail).toBeNull();
  });
});

describe("an agent on this computer, through its runner (ADR 0041)", () => {
  it("makes tasks as the owner does on a Cortex with local sign-in; another machine's still wait", async () => {
    const own = randomUUID();
    const { machine } = setup({ local: true, ownRunner: own });
    const here = await machine(null, own).call("create_task", {
      repository,
      title: "Mine",
      phases,
    });
    expect(here.text).toContain("Approval: approved when the user created it");
    const there = await machine(null).call("create_task", {
      repository,
      title: "Theirs",
      phases,
    });
    expect(there.text).toContain("Approval: needed.");
  });
});
