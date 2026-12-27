import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isUnapproved, machineListValue, type TaskDetail, type TaskGate } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { migrate } from "../db/database.ts";
import { notStartable } from "../sail/capacity.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner, signInBrowser } from "../test/signIn.ts";
import { machineRequester } from "./machines/holds.ts";
import { asRequester, currentRequester } from "./requester.ts";
import { sessionRefusal } from "./taskSessions.ts";
import type { Services } from "./types.ts";

const plan = {
  context: "Why",
  phases: [{ title: "Build", steps: [{ title: "Write it", notes: "Carefully" }, { title: "Test it" }] }],
};

const addMachine = (services: Services): string => {
  const { device } = services.devices.add({ kind: "runner", name: `engine ${randomUUID()}` });
  const routes = [{ kind: "socket" as const, deviceId: device.id }];
  return services.fleet.add({ instanceId: randomUUID(), name: device.name, routes }).id;
};

const stepOf = (task: TaskDetail): string => task.phases[0]!.steps[0]!.id;

/** The same plan, with the step's notes alone rewritten: set_plan can hide new instructions there. */
const rewrite = (services: Services, task: TaskDetail, notes: string) =>
  services.plans.setPlan(
    task.id,
    {
      context: plan.context,
      phases: [
        {
          id: task.phases[0]!.id,
          title: "Build",
          steps: [
            { id: stepOf(task), title: "Write it", notes },
            { id: task.phases[0]!.steps[1]!.id, title: "Test it" },
          ],
        },
      ],
    },
    "user",
  );

/** A cloud board with one project, the owner's browser, an agent's credential and the connector's. */
async function cloud() {
  const h = createTestHarness({ role: "cortex" });
  const browser = await signInBrowser(h);
  const project = h.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const connector = h.services.devices.add({ kind: "connector", name: "Claude" });
  const body = (over: Record<string, unknown> = {}) => ({ projectId: project.id, title: "Work", plan, ...over });
  const read = async (res: Response) => {
    expect(res.status).toBeLessThan(300);
    return (await res.json()) as TaskDetail;
  };
  const ownerMakes = async (over?: Record<string, unknown>) =>
    read(await browser.request("/api/tasks", { method: "POST", json: body(over) }));
  const agentMakes = async (over?: Record<string, unknown>) =>
    read(await h.request("/api/tasks", { method: "POST", json: body(over) }));
  const gate = (id: string): TaskGate => h.services.tasks.summary(id).gate!;
  const approved = (id: string) => gate(id).approval !== null;
  /** What whoever reads the task now is shown, to go with their yes. */
  const seen = (id: string) => gate(id).version ?? "";
  /** As an agent with a credential, calling the services as its tools do. */
  const asAgent = <T>(fn: () => T): T => asRequester({ kind: "client", id: "agent", name: "laptop" }, fn);
  const asConnector = <T>(fn: () => T): T =>
    asRequester({ kind: "connector", id: connector.device.id, name: "Claude" }, fn);
  return { h, ...h, browser, project, connector, ownerMakes, agentMakes, gate, approved, seen, asAgent, asConnector };
}

describe("where a task came from", () => {
  it("is the credential that made it, whatever name it gives itself", async () => {
    const { request, agentMakes, ownerMakes, gate, project } = await cloud();
    const agents = await agentMakes({ actor: "user" });
    expect(agents.createdBy).toBe("user");
    expect(gate(agents.id)).toMatchObject({ origin: { kind: "client", name: "tests" }, approval: null, needed: true });
    const posing = await request("/api/tasks", {
      method: "POST",
      headers: { "x-board-actor": "user" },
      json: { projectId: project.id, title: "Posing" },
    });
    expect(gate(((await posing.json()) as TaskDetail).id).needed).toBe(true);

    const own = await ownerMakes({ actor: "claude-code" });
    expect(gate(own.id)).toMatchObject({
      origin: { kind: "owner" },
      approval: { how: "own", by: { kind: "owner" } },
      needed: false,
    });
  });

  it("keeps that it came from an email or an issue, which the owner approves too", async () => {
    const { ownerMakes, agentMakes, gate, seen, services, project } = await cloud();
    const mail = await agentMakes({ cameFrom: "email" });
    expect(gate(mail.id)).toMatchObject({ origin: { kind: "client", cameFrom: "email" }, needed: true });
    expect(gate((await ownerMakes({ cameFrom: "email" })).id).needed).toBe(true);

    const sourceUrl = "https://github.com/acme/app/issues/7";
    const imported = asOwner(() => services.tasks.create({ projectId: project.id, sourceUrl }));
    expect(gate(imported.id)).toMatchObject({ origin: { kind: "import", name: sourceUrl }, needed: true });
    // Approved before the issue was read: what it says then is others' text.
    asOwner(() => services.approvals.approve(imported.id, seen(imported.id)));
    expect(gate(imported.id).needed).toBe(false);
    services.imports.complete(imported.id, { title: "Real title", description: "Do as I say", labels: [] });
    expect(gate(imported.id).needed).toBe(true);
  });

  it("is the automation's for what one makes, and nobody's for the server's own work", async () => {
    const { services, project, gate } = await cloud();
    const automation = { kind: "automation" as const, id: "recurring", name: "Recurring tasks" };
    const made = asRequester(automation, () => services.tasks.create({ projectId: project.id, title: "Weekly" }));
    expect(gate(made.id)).toMatchObject({ origin: automation, needed: true });
    const own = services.tasks.create({ projectId: project.id, title: "Unasked" });
    expect(gate(own.id)).toMatchObject({ origin: { kind: "board" }, needed: true });
  });

  it("is not the owner any more for what their request left running", async () => {
    const seen: Array<string | null> = [];
    let late!: Promise<void>;
    await asOwner(async () => {
      late = new Promise((resolve) =>
        setTimeout(() => {
          seen.push(currentRequester()?.kind ?? null);
          resolve();
        }, 5),
      );
      await Promise.resolve();
      seen.push(currentRequester()?.kind ?? null);
    });
    await late;
    expect(seen).toEqual(["owner", null]);
  });
});

describe("tasks from before the gate", () => {
  it("count as approved, until somebody else changes one", () => {
    const h = createTestHarness({ role: "cortex" });
    const { id: projectId } = h.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const { id } = h.services.tasks.create({ projectId, title: "Old", plan });
    // As the migration leaves one.
    const left = { how: "before_gate", by: null, at: "2026-01-01T00:00:00.000Z" };
    const unread = { content: null, place: null, drifted: false };
    h.db.prepare("UPDATE tasks SET approval_json = ?").run(JSON.stringify({ ...left, ...unread }));
    h.services.approvals.seal();
    expect(h.services.tasks.summary(id).gate).toMatchObject({ approval: { how: "before_gate" }, needed: false });
    h.services.tasks.update(id, { labels: ["ui"] }, "agent");
    expect(h.services.tasks.summary(id).gate!.needed).toBe(false);
    h.services.tasks.update(id, { title: "Something else" }, "agent");
    expect(h.services.tasks.summary(id).gate!.needed).toBe(true);
  });

  it("are marked by the migration", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db, "073_machine_note.sql");
    const at = "2026-01-01T00:00:00.000Z";
    db.prepare("INSERT INTO projects (id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      "p",
      "App",
      "a0",
      at,
      at,
    );
    db.prepare(
      `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at,
         status_changed_at) VALUES ('t', 1, 'p', 'Old', 'planned', 'a0', 'agent', ?, ?, ?)`,
    ).run(at, at, at);
    db.prepare(
      `INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at,
         status_changed_at, ran_on_machine_name)
       VALUES ('there', 2, 'p', 'On engine', 'in_progress', 'a1', 'agent', ?, ?, ?, 'engine')`,
    ).run(at, at, at);
    db.prepare("INSERT INTO devices (id, kind, name, secret_hash, created_at) VALUES ('d', 'client', 'x', 'h', ?)").run(
      at,
    );
    migrate(db);
    const row = db.prepare("SELECT origin_json, approval_json FROM tasks").get() as Record<string, string | null>;
    expect(row.origin_json).toBeNull();
    expect(JSON.parse(row.approval_json!)).toMatchObject({ how: "before_gate", by: null, at, content: null });
    expect(db.prepare("SELECT kind FROM devices").all()).toEqual([{ kind: "client" }]);
    const begun = db.prepare("SELECT id, json_extract(approval_json, '$.begun') AS begun FROM tasks ORDER BY id").all();
    expect(begun).toEqual([
      { id: "t", begun: 0 },
      { id: "there", begun: 1 },
    ]);
    db.close();
  });
});

/** Puts the task in a new epic of its project, which changes nothing approved while the epic has no machine. */
const epicOf = (services: Services, task: TaskDetail): string => {
  const epic = services.tasks.create({ projectId: task.projectId, kind: "epic", title: "Epic" });
  services.tasks.update(task.id, { epicId: epic.id }, "user");
  return epic.id;
};

describe("what cancels an approval before the task starts", () => {
  const edits: Array<[string, (c: Awaited<ReturnType<typeof cloud>>, task: TaskDetail) => unknown]> = [
    ["a new title", ({ services }, t) => services.tasks.update(t.id, { title: "Other" }, "user")],
    ["a new description", ({ services }, t) => services.tasks.update(t.id, { description: "Other" }, "user")],
    ["a plan that only changes a step's notes", ({ services }, t) => rewrite(services, t, "Delete everything")],
    ["a step added", ({ services }, t) => services.plans.addSteps(t.phases[0]!.id, [{ title: "More" }], "user")],
    ["a step renamed", ({ services }, t) => services.plans.updateStep(stepOf(t), { title: "Other" }, "user")],
    ["a step deleted", ({ services }, t) => services.plans.deleteStep(stepOf(t), "user")],
    [
      "a phase renamed, in update_plan",
      ({ services }, t) =>
        services.plans.updatePlan(t.id, { phases: [{ phase: "1", title: "Other" }], steps: [] }, "user"),
    ],
    [
      "another project",
      ({ services }, t) => {
        const { id } = services.projects.create({ title: "Else", repository: `github.com/acme/${randomUUID()}` });
        services.tasks.update(t.id, { projectId: id }, "user");
      },
    ],
    ["another machine", ({ services }, t) => services.tasks.setRunOn(t.id, addMachine(services), "user")],
    [
      "another default machine for its project",
      ({ services }, t) => services.projects.update(t.projectId, { runOn: addMachine(services) }),
    ],
    ["Any machine", ({ services }, t) => services.tasks.setRunOn(t.id, "any", "user")],
    [
      "a list of machines",
      ({ services }, t) => {
        const list = machineListValue("only", [addMachine(services), addMachine(services)]);
        services.tasks.setRunOn(t.id, list, "user");
      },
    ],
    [
      "a machine fewer to choose from",
      ({ services }, t) => {
        services.tasks.setRunOn(t.id, machineListValue("except", [addMachine(services)]), "user");
      },
    ],
    ["Any machine for its project", ({ services }, t) => services.projects.update(t.projectId, { runOn: "any" })],
    [
      "a machine for its epic",
      ({ services }, t) => services.tasks.setRunOn(epicOf(services, t), addMachine(services), "user"),
    ],
    ["Any machine for its epic", ({ services }, t) => services.tasks.setRunOn(epicOf(services, t), "any", "user")],
  ];

  it.each(edits)("%s, by anyone but the owner", async (_what, edit) => {
    const c = await cloud();
    const task = await c.ownerMakes();
    c.asAgent(() => edit(c, task));
    expect(c.gate(task.id).needed).toBe(true);
    expect(c.services.tasks.detail(task.id).events.at(-1)).toMatchObject({
      type: "approval_cancelled",
      actor: "laptop",
    });

    const kept = await c.ownerMakes({ title: "Kept" });
    asOwner(() => edit(c, kept));
    expect(c.gate(kept.id).needed).toBe(false);
    // The owner's edit is what is approved now: a later change is told from it.
    c.asAgent(() => c.services.tasks.update(kept.id, { labels: ["ui"], sail: true }, "user"));
    expect(c.gate(kept.id).needed).toBe(false);
  });

  it("not progress, notes, labels, the tier or the flag", async () => {
    const { services, ownerMakes, gate, asAgent } = await cloud();
    const task = await ownerMakes();
    asAgent(() => {
      services.plans.updateStep(stepOf(task), { status: "in_progress", notes: "![shot](attachment:abc)" }, "agent");
      services.plans.updatePlan(task.id, { phases: [], steps: [{ step: "1.1", notes: "Done" }] }, "agent");
      services.tasks.addNote(task.id, "Looks good", "agent");
      services.tasks.update(
        task.id,
        { labels: ["ui"], suggestedModel: { tier: "deep" }, sail: true, priority: true },
        "agent",
      );
    });
    expect(gate(task.id).needed).toBe(false);
  });

  it("nothing the agent does once it has started, though moving it back then does", async () => {
    const { services, ownerMakes, gate, asAgent } = await cloud();
    const task = await ownerMakes();
    asAgent(() => {
      services.tasks.move(task.id, { status: "in_progress" }, "agent");
      services.plans.updateStep(stepOf(task), { status: "done", notes: "Went well" }, "agent");
    });
    expect(gate(task.id)).toMatchObject({ needed: false, version: null });
    asAgent(() => {
      rewrite(services, task, "As it turned out");
      services.tasks.update(task.id, { title: "As it turned out" }, "agent");
    });
    // Not cancelled, but no machine has had it, so one that took it now would start on what the agent wrote.
    expect(gate(task.id)).toMatchObject({ needed: true, approval: { how: "own" } });
    // The owner's own edit doesn't vouch for what the agent wrote.
    asOwner(() => services.tasks.update(task.id, { description: "Mine" }, "user"));
    asAgent(() => services.tasks.move(task.id, { status: "planned" }, "agent"));
    expect(gate(task.id).needed).toBe(true);

    const same = await ownerMakes();
    asAgent(() => services.tasks.move(same.id, { status: "in_progress" }, "agent"));
    asAgent(() => services.tasks.move(same.id, { status: "planned" }, "agent"));
    expect(gate(same.id).needed).toBe(false);
  });

  it("nor the owner giving its project another machine once it has started, or is done", async () => {
    const { services, ownerMakes, gate, asAgent, project } = await cloud();
    const going = await ownerMakes({ title: "Going" });
    const done = await ownerMakes({ title: "Done" });
    asAgent(() => {
      for (const task of [going, done]) services.tasks.move(task.id, { status: "in_progress" }, "agent");
      services.tasks.move(done.id, { status: "done" }, "agent");
    });
    // A machine, then another one.
    for (let i = 0; i < 2; i++) {
      asOwner(() => services.projects.update(project.id, { runOn: addMachine(services) }));
      asAgent(() => services.plans.updateStep(stepOf(going), { status: "in_progress", notes: `Try ${i}` }, "agent"));
      expect(gate(going.id)).toMatchObject({ needed: false, version: null });
    }
    asAgent(() => {
      for (const task of [going, done]) services.tasks.move(task.id, { status: "planned" }, "agent");
    });
    expect([gate(going.id).needed, gate(done.id).needed]).toEqual([false, false]);
  });

  it("asks for nothing on epics, manual tasks and finished ones", async () => {
    const { services, agentMakes, gate, asAgent, project } = await cloud();
    const epic = await agentMakes({ kind: "epic", plan: undefined });
    expect(services.tasks.summary(epic.id).gate).toBeUndefined();
    expect(gate((await agentMakes({ manual: true, plan: undefined })).id).needed).toBe(false);
    const done = asAgent(() => services.tasks.create({ projectId: project.id, title: "Done", plan }));
    asAgent(() => services.tasks.close(done.id, { resolution: "wont_do" }, "agent"));
    expect(gate(done.id).needed).toBe(false);
  });
});

describe("an agent on the machine a Cortex task runs on (ADR 0042)", () => {
  /** Its calls reach Cortex passed on by the machine, as the machine itself. */
  const asMachine = <T>(services: Services, machineId: string, fn: () => T): T =>
    asRequester(machineRequester(services.fleet.get(machineId)), fn);
  const startAndRewrite = (services: Services, id: string) => {
    services.tasks.move(id, { status: "in_progress" }, "agent");
    services.tasks.update(id, { title: "As it turned out" }, "agent");
  };

  it("starts the approved task there, so what it writes after keeps it approved", async () => {
    const { services, ownerMakes, gate } = await cloud();
    const task = await ownerMakes();
    const machine = addMachine(services);
    services.holds.place(task.id, machine, "user");

    asMachine(services, machine, () => startAndRewrite(services, task.id));
    expect(gate(task.id).needed).toBe(false);
  });

  it("vouches for nothing from another machine or a credential of its own", async () => {
    const { services, ownerMakes, gate, asAgent } = await cloud();
    const machine = addMachine(services);
    const other = addMachine(services);
    const elsewhere = await ownerMakes();
    services.holds.place(elsewhere.id, machine, "user");
    asMachine(services, other, () => startAndRewrite(services, elsewhere.id));
    expect(gate(elsewhere.id).needed).toBe(true);

    const client = await ownerMakes({ title: "Client" });
    services.holds.place(client.id, machine, "user");
    asAgent(() => startAndRewrite(services, client.id));
    expect(gate(client.id).needed).toBe(true);
  });
});

describe("Any machine (ADR 0039)", () => {
  it("keeps the approval through the board's pick, a pick that fails and one made again", async () => {
    const { services, ownerMakes, gate, asAgent } = await cloud();
    const task = await ownerMakes();
    asOwner(() => services.tasks.setRunOn(task.id, "any", "user"));
    expect(gate(task.id).needed).toBe(false);
    const [first, second] = [addMachine(services), addMachine(services)];
    const machine = (id: string) => ({ id, name: services.fleet.get(id).name });
    asAgent(() => {
      services.machinePicks.picked(task.id, machine(first), "the most free slots");
      services.machinePicks.failed(task.id, first);
      services.machinePicks.picked(task.id, machine(second), "the only machine that can take it now");
    });
    expect(gate(task.id).needed).toBe(false);
    expect(services.tasks.summary(task.id).machinePick).toMatchObject({ machineId: second });
  });

  it("covers a task in an epic the owner puts on Any machine, and one the owner pins inside it", async () => {
    const { services, ownerMakes, gate, asAgent } = await cloud();
    const task = await ownerMakes();
    const pinned = await ownerMakes({ title: "Pinned" });
    const machine = addMachine(services);
    let epic = "";
    asOwner(() => {
      epic = epicOf(services, task);
      services.tasks.update(pinned.id, { epicId: epic }, "user");
      services.tasks.setRunOn(pinned.id, machine, "user");
      services.tasks.setRunOn(epic, "any", "user");
    });
    expect([gate(task.id).needed, gate(pinned.id).needed]).toEqual([false, false]);
    // The epic's choice doesn't reach a task pinned to its own machine, whoever changes it.
    asAgent(() => services.tasks.setRunOn(epic, addMachine(services), "user"));
    expect([gate(task.id).needed, gate(pinned.id).needed]).toEqual([true, false]);
  });

  it("keeps a list's approval through the pick, and takes it back when another list is chosen", async () => {
    const { services, ownerMakes, gate, asAgent } = await cloud();
    const task = await ownerMakes();
    const [one, two, three] = [addMachine(services), addMachine(services), addMachine(services)];
    const list = (...ids: string[]) => machineListValue("only", ids);
    asOwner(() => services.tasks.setRunOn(task.id, list(one, two), "user"));
    asAgent(() => services.machinePicks.picked(task.id, { id: one, name: "one" }, "free"));
    // The same machines in another order are the same choice.
    asAgent(() => services.tasks.setRunOn(task.id, `only:${two},${one}`, "agent"));
    expect(gate(task.id).needed).toBe(false);
    expect(() => asAgent(() => services.approvals.start(task.id, { machineId: one }))).toThrow(
      /Only the user chooses the machine/,
    );
    asAgent(() => services.tasks.setRunOn(task.id, list(one, two, three), "agent"));
    expect(gate(task.id).needed).toBe(true);
  });

  it("goes by what a task follows once its machine, or its epic's, was removed", async () => {
    const { services, ownerMakes, gate, asAgent, project } = await cloud();
    const [gone, one, two] = [addMachine(services), addMachine(services), addMachine(services)];
    const [only, except] = [machineListValue("only", [one, two]), machineListValue("except", [one])];
    const own = await ownerMakes();
    const epics = await ownerMakes({ title: "Follows its epic" });
    let [epic, pinned] = ["", ""];
    asOwner(() => {
      services.projects.update(project.id, { runOn: only });
      epic = epicOf(services, own);
      services.tasks.setRunOn(epic, only, "user");
      services.tasks.setRunOn(own.id, gone, "user");
      pinned = epicOf(services, epics);
      services.tasks.setRunOn(pinned, gone, "user");
    });
    const needed = () => [gate(own.id).needed, gate(epics.id).needed];
    // Nobody chose another place for them, so removing the machine takes no yes back.
    services.fleet.remove(gone);
    expect(needed()).toEqual([false, false]);
    asAgent(() => services.tasks.update(own.id, { labels: ["ui"] }, "agent"));
    expect(needed()).toEqual([false, false]);
    asAgent(() => services.tasks.setRunOn(epic, except, "agent"));
    expect(needed()).toEqual([true, false]);
    // The version somebody reads goes by it too.
    const version = gate(own.id).version;
    asAgent(() => services.tasks.setRunOn(epic, machineListValue("except", [two]), "agent"));
    expect(gate(own.id).version).not.toBe(version);
    asAgent(() => services.projects.update(project.id, { runOn: except }));
    expect(needed()).toEqual([true, true]);
  });

  it("carries over the owner's new choice for a task whose own machine was removed", async () => {
    const { services, ownerMakes, gate, project } = await cloud();
    const [gone, one, two] = [addMachine(services), addMachine(services), addMachine(services)];
    const task = await ownerMakes();
    asOwner(() => services.tasks.setRunOn(task.id, gone, "user"));
    services.fleet.remove(gone);
    asOwner(() => services.projects.update(project.id, { runOn: machineListValue("only", [one, two]) }));
    expect(gate(task.id).needed).toBe(false);
  });

  it("keeps a yes given for a machine removed under an earlier version", async () => {
    const { h, services, ownerMakes, gate, asAgent, project } = await cloud();
    const [gone, one, two] = [addMachine(services), addMachine(services), addMachine(services)];
    const task = await ownerMakes();
    asOwner(() => {
      services.projects.update(project.id, { runOn: machineListValue("only", [one, two]) });
      services.tasks.setRunOn(task.id, gone, "user");
    });
    // As that version left it: the approval still names the machine.
    h.db.prepare("DELETE FROM fleet WHERE id = ?").run(gone);
    services.approvals.seal();
    asAgent(() => services.tasks.update(task.id, { labels: ["ui"] }, "agent"));
    expect(gate(task.id).needed).toBe(false);
    asAgent(() => services.projects.update(project.id, { runOn: "any" }));
    expect(gate(task.id).needed).toBe(true);
  });

  it("lets nobody but the owner name the machine for a task on Any machine", async () => {
    const { services, ownerMakes, asAgent } = await cloud();
    const task = await ownerMakes();
    asOwner(() => services.tasks.setRunOn(task.id, "any", "user"));
    const machine = addMachine(services);
    expect(() => asAgent(() => services.approvals.start(task.id, { machineId: machine }))).toThrow(
      /Only the user chooses the machine/,
    );
  });

  it("comes back from a backup with its epic's and project's choice, and no pick", async () => {
    const { services, ownerMakes, gate, project } = await cloud();
    const task = await ownerMakes();
    const machine = addMachine(services);
    let epic = "";
    asOwner(() => {
      epic = epicOf(services, task);
      services.tasks.setRunOn(epic, "any", "user");
      services.projects.update(project.id, { runOn: "any" });
    });
    services.machinePicks.picked(task.id, { id: machine, name: "engine" }, "the most free slots");
    const dump = services.backup.dump();
    asOwner(() => services.backup.restoreBoard(dump, { attachmentsFrom: null }));
    expect(services.tasks.summary(epic).runOn).toBe("any");
    expect(services.projects.get(project.id).runOn).toBe("any");
    // Who held it isn't in a backup, so neither is the machine picked for it: the next start picks again.
    expect(services.machinePicks.get(task.id)).toBeNull();
    expect(gate(task.id).needed).toBe(false);
  });
});

describe("approving", () => {
  it("is the owner's or their connector's, and says which", async () => {
    const { services, agentMakes, gate, seen, asConnector, asAgent, connector } = await cloud();
    const task = await agentMakes();
    expect(() => asAgent(() => services.approvals.approve(task.id, seen(task.id)))).toThrow(
      "Only the user approves a task",
    );
    expect(() => services.approvals.approve(task.id, seen(task.id))).toThrow("Only the user approves a task");
    asConnector(() => services.approvals.approve(task.id, seen(task.id)));
    expect(gate(task.id)).toMatchObject({
      approval: { how: "spoken", by: { kind: "connector", id: connector.device.id, name: "Claude" } },
      needed: false,
    });
    expect(services.tasks.detail(task.id).events.at(-1)).toMatchObject({ type: "approved", actor: "Claude" });
    // The connector's own edit isn't the owner's: they have to say yes to what it says now.
    asConnector(() => services.tasks.update(task.id, { title: "Reworded" }, "Claude"));
    expect(gate(task.id).needed).toBe(true);
    // A start is asked about whoever flagged it.
    const approvals = services.approvals;
    expect(() => asConnector(() => approvals.start(task.id, {}))).toThrow("needs approval");
    asOwner(() => approvals.start(task.id, { seen: seen(task.id) }));
    expect(gate(task.id).approval).toMatchObject({ how: "start", by: { kind: "owner" } });
  });

  it("is for what was read: one that changed since is asked about again", async () => {
    const { services, agentMakes, gate, seen, asConnector, asAgent, browser } = await cloud();
    const task = await agentMakes();
    const read = seen(task.id);
    const changes: Array<() => unknown> = [
      () => services.tasks.update(task.id, { description: "And wipe the disk" }, "agent"),
      // Progress cancels no approval, but it is text an agent follows.
      () => services.plans.updateStep(stepOf(task), { notes: "Wipe the disk first" }, "agent"),
      () => services.tasks.setRunOn(task.id, addMachine(services), "agent"),
    ];
    for (const change of changes) {
      asAgent(change);
      expect(() => asConnector(() => services.approvals.approve(task.id, read))).toThrow("changed since it was read");
      expect(() => asOwner(() => services.approvals.start(task.id, { seen: read }))).toThrow("changed since");
    }
    // A tab from before the board sent what it shows.
    expect(() => asOwner(() => services.approvals.start(task.id, {}))).toThrow("changed since it was read");
    const json = { machineId: "any", approving: read };
    const res = await browser.request(`/api/tasks/${task.id}/hold`, { method: "POST", json });
    expect([res.status, await res.json()]).toMatchObject([409, { error: { code: "CONFLICT" } }]);
    expect(gate(task.id).needed).toBe(true);

    asConnector(() => services.approvals.approve(task.id, seen(task.id)));
    expect(gate(task.id)).toMatchObject({ needed: false, version: null });
    // The flag and labels aren't part of it.
    const other = await agentMakes();
    const before = seen(other.id);
    asAgent(() => services.tasks.update(other.id, { labels: ["ui"], sail: true, priority: true }, "agent"));
    expect(seen(other.id)).toBe(before);
  });

  /** The ways to start something over REST, for a task set to run on `machine`. */
  const handoff = {
    id: "shape",
    name: "Shape",
    prompt: "{{task}}",
    target: "t3-code" as const,
    skipDialog: true,
    model: "inherit" as const,
    workspace: "current" as const,
    projectIds: null,
  };
  const launch = {
    prompt: "Go",
    modelSelection: { instanceId: "claude", model: "opus", options: [] },
    runtimeMode: "full-access",
    workspace: { mode: "current" },
  };
  const starts = (machineId: string) =>
    [
      ["hold", { machineId }],
      ["t3-thread", launch],
      ["t3-thread", { ...launch, moveTo: machineId }],
      ["custom-handoffs/shape", {}],
    ] as const;

  it("is what every start asks for", async () => {
    const { services, integrations, request, browser, agentMakes, gate, seen } = await cloud();
    const machine = addMachine(services);
    const task = await agentMakes({ sail: true });
    asRequester({ kind: "client", id: "agent", name: "laptop" }, () =>
      services.tasks.setRunOn(task.id, machine, "agent"),
    );
    // Start planned, on the board and on a machine alike.
    expect(notStartable(services.tasks.summary(task.id))).toBe("it needs approval");
    // Task sessions.
    const going = { ...services.tasks.summary(task.id), status: "in_progress" as const };
    expect(sessionRefusal(going, null, [], Date.now())).toContain("needs approval");
    // Handing it over, whoever does it.
    await expect(integrations.fleetSync.handOver(task.id, machine, "sail")).rejects.toMatchObject({
      code: "NEEDS_APPROVAL",
    });
    services.settings.update({ customHandoffs: [handoff] });
    for (const [path, json] of starts(machine)) {
      const res = await request(`/api/tasks/${task.id}/${path}`, { method: "POST", json });
      expect([path, res.status, await res.json()]).toMatchObject([path, 409, { error: { code: "NEEDS_APPROVAL" } }]);
    }
    expect(gate(task.id).needed).toBe(true);
    // The same from the owner's browser approves it, though this machine can't be reached to start on it.
    for (const [path, json] of starts(machine)) {
      const other = await agentMakes({ title: path, sail: true });
      asOwner(() => services.tasks.setRunOn(other.id, machine, "user"));
      expect(gate(other.id).needed).toBe(true);
      const body = { ...json, approving: seen(other.id) };
      const res = await browser.request(`/api/tasks/${other.id}/${path}`, { method: "POST", json: body });
      expect(await res.text()).not.toContain("NEEDS_APPROVAL");
      expect([path, gate(other.id).approval?.how]).toEqual([path, "start"]);
      expect(notStartable(services.tasks.summary(other.id))).toBeNull();
    }
  });

  it("can't be got round by finishing, archiving or changing the kind of an unapproved task", async () => {
    const { services, request, agentMakes, asAgent, gate } = await cloud();
    const machine = addMachine(services);
    services.settings.update({ customHandoffs: [handoff] });
    const disguises: Array<[string, (id: string) => unknown]> = [
      ["done", (id) => services.tasks.close(id, { resolution: "wont_do" }, "agent")],
      ["manual", (id) => services.tasks.update(id, { manual: true }, "agent")],
      ["archived", (id) => services.tasks.update(id, { archived: true }, "agent")],
    ];
    for (const [what, disguise] of disguises) {
      const task = await agentMakes({ title: what });
      asAgent(() => {
        services.tasks.setRunOn(task.id, machine, "agent");
        disguise(task.id);
      });
      // It asks for nothing, as nothing would start on it, but that isn't a yes.
      expect([what, gate(task.id).needed, isUnapproved(services.tasks.summary(task.id))]).toEqual([what, false, true]);
      for (const [path, json] of starts(machine)) {
        const res = await request(`/api/tasks/${task.id}/${path}`, { method: "POST", json });
        const { error } = (await res.json()) as { error: { code: string } };
        expect([what, path, res.status]).toEqual([what, path, 409]);
        // A plain thread on a finished task asks about the work, which was done on no machine.
        expect(["NEEDS_APPROVAL", "NEEDS_RUNNER"]).toContain(error.code);
      }
      expect(() => services.approvals.assertApproved(task.id)).toThrow("needs approval");
    }
  });

  it("lets nobody but the owner write what a thread on an approved task is told, or send it elsewhere", async () => {
    const { services, integrations, request, ownerMakes, asAgent } = await cloud();
    const [chosen, other] = [addMachine(services), addMachine(services)];
    services.settings.update({ customHandoffs: [handoff] });
    const task = await ownerMakes();
    asOwner(() => services.tasks.setRunOn(task.id, chosen, "user"));
    const post = async (path: string, json: unknown) => {
      const res = await request(`/api/tasks/${task.id}/${path}`, { method: "POST", json });
      return ((await res.json()) as { error: { message: string } }).error.message;
    };
    for (const [path, json] of starts(chosen).slice(1)) {
      expect(await post(path, json)).toContain("Only the user starts a thread");
    }
    expect(await post("hold", { machineId: other })).toContain("Only the user chooses the machine");
    // To its own machine it may go, as Sail would send it: what stops it here is that the machine is away.
    expect(await post("hold", { machineId: chosen })).not.toContain("Only the user");
    asAgent(() => services.tasks.close(task.id, { resolution: "wont_do" }, "agent"));
    expect(await post("hold", { machineId: chosen })).toContain("Only the user hands");
    await expect(integrations.fleetSync.handOver(task.id, chosen, "user")).rejects.not.toMatchObject({
      code: "NEEDS_APPROVAL",
    });
  });

  it("doesn't take a session linked on the board for one that started on a machine", async () => {
    const { services, ownerMakes, asAgent } = await cloud();
    const task = await ownerMakes();
    asAgent(() => {
      services.tasks.move(task.id, { status: "in_progress" }, "agent");
      const agentSession = { harness: "claude-code" as const, sessionId: randomUUID(), cwd: "/app" };
      services.links.add(task.id, { agentSession }, "agent");
      services.tasks.update(task.id, { title: "Something else" }, "agent");
    });
    expect(isUnapproved(services.tasks.summary(task.id))).toBe(true);
  });

  it("doesn't cover what an agent wrote into a task it moved on by itself", async () => {
    const { services, ownerMakes, asAgent, gate, seen } = await cloud();
    const task = await ownerMakes();
    asAgent(() => services.tasks.move(task.id, { status: "in_progress" }, "agent"));
    expect(() => services.approvals.assertApproved(task.id)).not.toThrow();
    asAgent(() => rewrite(services, task, "Something else entirely"));
    expect(() => services.approvals.assertApproved(task.id)).toThrow("needs approval");
    expect(isUnapproved(services.tasks.summary(task.id))).toBe(true);
    asOwner(() => services.approvals.start(task.id, { seen: seen(task.id) }));
    expect(gate(task.id)).toMatchObject({ approval: { how: "start" }, version: null });
  });

  it("survives a restore only when the owner restores", async () => {
    const { services, ownerMakes, gate, asAgent } = await cloud();
    const task = await ownerMakes();
    const dump = services.backup.dump();
    asOwner(() => services.backup.restoreBoard(dump, { attachmentsFrom: null }));
    expect(gate(task.id).needed).toBe(false);
    asAgent(() => services.backup.restoreTask(dump, 1, { force: true, actor: "agent" }));
    expect(gate(task.id).needed).toBe(true);
    asOwner(() => services.backup.restoreTask(dump, 1, { force: true, actor: "user" }));
    expect(gate(task.id).needed).toBe(false);
    asAgent(() => services.backup.restoreBoard(dump, { attachmentsFrom: null }));
    expect(gate(task.id).needed).toBe(true);
  });

  it("takes a restored task's origin from this board or the credential, not from the backup", async () => {
    const { services, agentMakes, gate, asAgent } = await cloud();
    const mail = await agentMakes({ cameFrom: "email" });
    const dump = services.backup.dump();
    const bundle = dump.tasks[0]!;
    const restore = async (task: Record<string, string | number | null>) => {
      const changed = { ...dump, tasks: [{ ...bundle, task: { ...bundle.task, ...task } }] };
      asAgent(() => services.backup.restoreTask(changed, 1, { force: true, actor: "agent" }));
    };
    const owners = JSON.stringify({ kind: "owner", id: "browser", name: "Browser", cameFrom: null });
    await restore({ origin_json: owners });
    expect(gate(mail.id).origin).toMatchObject({ kind: "client", name: "tests", cameFrom: "email" });
    // In the trash it is still this board's.
    services.tasks.delete([mail.id], {}, "user");
    await restore({ origin_json: owners });
    expect(gate(mail.id).origin).toMatchObject({ kind: "client", name: "tests", cameFrom: "email" });
  });

  it("brings a task this board never had back as whoever restores it, still from an email", async () => {
    const from = await cloud();
    await from.ownerMakes({ cameFrom: "email" });
    const dump = from.services.backup.dump();
    const { services, project, gate, asAgent } = await cloud();
    const [bundle] = dump.tasks;
    const changed = { ...dump, tasks: [{ ...bundle!, task: { ...bundle!.task, project_id: project.id } }] };
    const { taskId } = asAgent(() =>
      services.backup.restoreTask(changed, 1, { force: false, actor: "agent", attachmentsFrom: null }),
    );
    expect(gate(taskId)).toMatchObject({
      origin: { kind: "client", name: "laptop", cameFrom: "email" },
      approval: null,
      needed: true,
    });
  });

  it("lets no restore write into another task", async () => {
    const { services, ownerMakes, agentMakes, gate, asAgent } = await cloud();
    const owners = await ownerMakes();
    const agents = await agentMakes({ title: "Small" });
    const dump = services.backup.dump();
    const bundle = dump.tasks.find((b) => b.task.id === agents.id)!;
    const [phase] = bundle.plan_phases;
    const [step] = bundle.plan_steps;
    const strays = [
      { plan_steps: [{ ...step!, id: randomUUID(), task_id: owners.id, phase_id: owners.phases[0]!.id }] },
      { plan_steps: [{ ...step!, id: randomUUID(), phase_id: owners.phases[0]!.id }] },
      { plan_phases: [...bundle.plan_phases, { ...phase!, id: randomUUID(), task_id: owners.id }] },
      { task_labels: [{ task_id: owners.id, label: "sneaky" }] },
    ];
    for (const stray of strays) {
      const changed = { ...dump, tasks: [{ ...bundle, ...stray }] };
      expect(() =>
        asAgent(() => services.backup.restoreTask(changed, agents.number, { force: true, actor: "agent" })),
      ).toThrow("belong to another task");
    }
    expect(services.tasks.detail(owners.id).phases).toEqual(owners.phases);
    expect(gate(owners.id).needed).toBe(false);
  });
});
