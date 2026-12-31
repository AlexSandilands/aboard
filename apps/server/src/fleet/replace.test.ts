import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { machineListValue, type FleetResponse, type LogbookEntry, type Machine } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import type { createTestHarness } from "../test/harness.ts";
import { testEnv } from "../test/gitEnv.ts";
import { createGitFixture } from "../test/gitRepo.ts";
import { asOwner, signInBrowser } from "../test/signIn.ts";
import { defaultRunGit } from "../integrations/backup/backup.ts";

// A wiped machine's new install in its place (docs/features/fleet.md#replacing-a-machine), with real git: "engine" was
// wiped, and "engine 2" is what came back. The two are reached over HTTP as the other tests do; their records say they
// connect by themselves, which is all a replace asks.

const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).toReversed()) await stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
/** The machines' credentials, beside the tests' own and the owner's browser. */
const runnerDevices = (services: ReturnType<typeof createTestHarness>["services"]) =>
  services.devices.list().filter((d) => d.kind === "runner");
const typed = (events: readonly LogbookEntry[], type: string) =>
  events.filter((e) => e.type === type).map((e) => e.payload);

async function setup() {
  const repo = createGitFixture();
  stops.push(() => repo.cleanup());
  const clone = (name: string) => {
    const dir = join(repo.root, name);
    execFileSync("git", ["clone", "--quiet", repo.origin, dir], { env: testEnv(), stdio: "ignore" });
    return dir;
  };
  const engineRepo = clone("engine-app");
  const freshRepo = clone("fresh-app");
  const worktrees = join(repo.root, "engine-worktrees");
  mkdirSync(worktrees);
  const quiet = { sailGit: defaultRunGit, log: { warn: () => {} } };
  const pair = await createBoardAndRunner({
    autoSetUp: false,
    runnerWorktreesDir: worktrees,
    runner: quiet,
  });
  stops.push(pair.stop);
  const { board, runner: engine, machine, link } = pair;
  const { services } = board;
  const fresh = await pair.addRunner("engine 2", {
    worktreesDir: join(repo.root, "fresh-worktrees"),
    integrations: quiet,
  });
  const remote = "github.com/acme/app";
  const project = services.projects.create({ title: "App", repository: remote });
  const copied = { id: project.id, title: "App", remote, remoteUrl: `https://${remote}` };
  await engine.services.workingCopies.setCheckout(copied, engineRepo);
  await board.integrations.fleet.check(machine.id);

  /** The credential the machine connects with. */
  const deviceOf = (id: string) => {
    const [route] = services.fleet.get(id).routes;
    if (!route) throw new Error("The machine has no connection");
    return route.deviceId;
  };
  const devices = { engine: deviceOf(machine.id), fresh: deviceOf(fresh.machine.id) };

  const add = (title: string) => asOwner(() => services.tasks.create({ projectId: project.id, title, plan: PLAN }));
  const handOver = (id: string) => asOwner(() => board.integrations.fleetSync.handOver(id, machine.id, "user"));
  /** A task at work on engine: the work came with it, so nothing of it is kept there but its worktree (ADR 0042). */
  const startOnEngine = async (title: string) => {
    const task = add(title);
    await handOver(task.id);
    services.tasks.move(task.id, { status: "in_progress" }, "claude");
    return { task };
  };
  const wipe = async () => {
    await link(false);
    services.disconnects.disconnected(machine.id);
  };
  // A change to the Fleet is the owner's, from a browser.
  const owner = await signInBrowser(board);
  const replaceWith = (with_: Machine | { id: string; instanceId: string }) =>
    owner.request(`/api/fleet/${machine.id}/replace`, {
      method: "POST",
      json: { machineId: with_.id, instanceId: with_.instanceId },
    });
  const refused = async () => {
    const res = await replaceWith(fresh.machine);
    expect(res.status).toBe(409);
    return ((await res.json()) as { error: { message: string } }).error.message;
  };
  const replace = async () => {
    const res = await replaceWith(fresh.machine);
    expect(res.status).toBe(200);
    return (await res.json()) as Machine;
  };
  /** Sets the project up on the new install, and has the board look at it again. */
  const setUpOnFresh = async () => {
    await fresh.app.services.workingCopies.setCheckout(copied, freshRepo);
    await board.integrations.fleet.check(fresh.machine.id);
  };
  const detail = (id: string) => services.tasks.detail(id);
  const card = async (id: string) =>
    ((await (await board.request("/api/fleet")).json()) as FleetResponse).machines.find((m) => m.id === id)!;
  return {
    board,
    services,
    machine,
    fresh,
    project,
    devices,
    add,
    handOver,
    startOnEngine,
    wipe,
    replaceWith,
    replace,
    refused,
    setUpOnFresh,
    detail,
    card,
  };
}

describe("replacing a machine", () => {
  it("gives the new install the old one's name, prefix, note, limits, CLI paths, projects and settings", async () => {
    const t = await setup();
    const { services, machine, fresh } = t;
    services.fleet.update(machine.id, { name: "Big engine", prefix: "B", note: "strong GPU" });
    services.sail.setMachineLimits(machine.id, { maxConcurrent: 1 });
    services.fleet.setCliPath(machine.id, "codex", "/opt/codex");
    services.projects.update(t.project.id, { runOn: machine.id });
    const chosen = t.add("Chosen");
    services.tasks.setRunOn(chosen.id, machine.id, "user");
    // A task is set to run only on a machine with its project set up.
    await t.setUpOnFresh();
    const forFresh = t.add("For the new one");
    services.tasks.setRunOn(forFresh.id, fresh.machine.id, "user");
    const limits = services.sail.machineLimits(machine.id);
    await t.wipe();

    const after = await t.replace();
    expect(after).toMatchObject({
      id: machine.id,
      instanceId: fresh.machine.instanceId,
      name: "Big engine",
      prefix: "B",
      note: "strong GPU",
    });
    expect(services.fleet.list()).toHaveLength(1);
    expect(services.fleet.get(machine.id).disconnectedAt).toBeNull();
    expect(services.sail.machineLimits(machine.id)).toEqual(limits);
    expect(services.fleet.cliPaths(machine.id)).toEqual({ codex: "/opt/codex" });
    expect(services.projects.get(t.project.id).runOn).toBe(machine.id);
    expect(t.detail(chosen.id)).toMatchObject({ runOn: machine.id, number: chosen.number, status: "planned" });
    expect(t.detail(forFresh.id).runOn).toBe(machine.id);

    // The old install's credential is gone, and the new one's goes by the name.
    expect(services.devices.active(t.devices.engine)).toBe(false);
    expect(runnerDevices(services).map((d) => [d.id, d.name])).toEqual([[t.devices.fresh, "Big engine"]]);
    await t.board.integrations.fleet.check(machine.id);
    expect((await t.card(machine.id)).connection).toBe("connected");
  });

  it("puts it in the lists of machines the new install was on, with the owner's yes, and no other's", async () => {
    const t = await setup();
    const { services, machine, fresh } = t;
    const spare = services.fleet.add({
      instanceId: randomUUID(),
      name: "spare",
      routes: [{ kind: "socket", deviceId: "spare" }],
    });
    const only = (...ids: string[]) => machineListValue("only", ids);
    const except = (...ids: string[]) => machineListValue("except", ids);
    const [kept, changed] = [t.add("Kept"), t.add("Changed since")];
    const [epic, idea] = asOwner(() => [
      services.tasks.create({ projectId: t.project.id, title: "Epic", kind: "epic" }),
      services.tasks.create({ projectId: t.project.id, title: "Idea" }),
    ]);
    const inEpic = asOwner(() => services.tasks.create({ projectId: t.project.id, title: "In it", epicId: epic.id }));
    asOwner(() => {
      services.projects.update(t.project.id, { runOn: except(fresh.machine.id) });
      for (const task of [epic, idea]) services.tasks.setRunOn(task.id, except(fresh.machine.id), "user");
      for (const task of [kept, changed]) {
        services.tasks.setRunOn(task.id, only(fresh.machine.id, spare.id), "user");
        services.approvals.approve(task.id, services.tasks.summary(task.id).gate!.version ?? "");
      }
    });
    const needed = (id: string) => services.tasks.summary(id).gate!.needed;
    expect([needed(kept.id), needed(changed.id)]).toEqual([false, false]);
    // Still another place than what was approved once the new install is the old machine.
    services.tasks.setRunOn(changed.id, except(fresh.machine.id), "agent");
    expect(needed(changed.id)).toBe(true);
    await t.wipe();
    t.board.events.length = 0;
    await t.replace();
    expect(services.projects.get(t.project.id).runOn).toBe(except(machine.id));
    expect(t.detail(kept.id).runOn).toBe(only(machine.id, spare.id));
    expect(t.detail(changed.id).runOn).toBe(except(machine.id));
    expect([needed(kept.id), needed(changed.id)]).toEqual([false, true]);

    // Open pages hear of each choice that changed, Backlog tasks and an epic's among them, with no reload.
    const heard = t.board.events;
    const project = heard.findLast((e) => e.type === "project.upserted" && e.project.id === t.project.id);
    expect(project).toMatchObject({ project: { runOn: except(machine.id) } });
    const card = (id: string) => heard.findLast((e) => e.type === "task.upserted" && e.task.id === id);
    for (const id of [epic.id, idea.id]) expect(card(id)).toMatchObject({ task: { runOn: except(machine.id) } });
    expect(card(inEpic.id)).toMatchObject({ task: { epicRunOn: except(machine.id) } });
  });

  it("approves nothing for a started task whose epic's machines an agent changed since", async () => {
    const t = await setup();
    const { services, machine, fresh } = t;
    await t.setUpOnFresh();
    const task = t.add("Started");
    const epic = asOwner(() => {
      const { id } = services.tasks.create({ projectId: t.project.id, title: "Epic", kind: "epic" });
      services.tasks.update(task.id, { epicId: id }, "user");
      services.tasks.setRunOn(id, fresh.machine.id, "user");
      services.tasks.move(task.id, { status: "in_progress" }, "user");
      return id;
    });
    const needed = () => services.tasks.summary(task.id).gate!.needed;
    services.tasks.setRunOn(epic, machineListValue("except", [fresh.machine.id]), "agent");
    await t.wipe();
    await t.replace();
    expect(services.tasks.summary(task.id).epicRunOn).toBe(machineListValue("except", [machine.id]));
    services.tasks.move(task.id, { status: "planned" }, "agent");
    expect(needed()).toBe(true);
  });

  it("is refused until it is safe, each time with what to do", async () => {
    const t = await setup();
    const { services, machine, fresh } = t;
    expect((await t.card(fresh.machine.id)).replaces).toMatchObject({ id: machine.id, name: "engine" });
    expect((await t.card(machine.id)).replaces).toBeNull();
    expect(await t.refused()).toContain("wait until it counts as disconnected");
    await t.wipe();
    expect((await t.card(fresh.machine.id)).replaces).toEqual({ id: machine.id, name: "engine", refusal: null });

    await t.setUpOnFresh();
    const own = t.add("Its own");
    await asOwner(() => t.board.integrations.fleetSync.handOver(own.id, fresh.machine.id, "user"));
    expect(await t.refused()).toBe(`engine 2 has tasks of its own: #${own.number}. Take them back to the board first.`);
    await asOwner(() => t.board.integrations.fleetSync.release(own.id, {}, "user"));

    expect((await t.replaceWith({ id: fresh.machine.id, instanceId: randomUUID() })).status).toBe(409);
    expect((await t.replaceWith({ id: "nobody", instanceId: randomUUID() })).status).toBe(404);
    // Nothing of any refusal stuck.
    expect(services.fleet.list()).toHaveLength(2);
    expect(runnerDevices(services)).toHaveLength(2);
    await t.replace();
  });

  it("keeps what wasn't started on the machine, still set to run there, with Sail off", async () => {
    const t = await setup();
    const task = t.add("Waiting");
    await t.handOver(task.id);
    await t.wipe();
    // Losing contact turned it off already; the user may have turned it on again since.
    t.services.tasks.update(task.id, { sail: true }, "user");
    await t.replace();
    const after = t.detail(task.id);
    // The new install has the machine's id: the task still runs there, and nothing of it was kept on the old one.
    expect(after).toMatchObject({
      hold: { machineId: t.machine.id },
      runOn: t.machine.id,
      status: "planned",
      sail: false,
      attention: [],
    });
    expect(after.number).toBe(task.number);
    expect(typed(after.events, "machine_replaced")).toEqual([{ machine: "engine", started: false, sailOff: true }]);
  });

  it("keeps what was started on the machine, flagged for the work the old install never pushed", async () => {
    const t = await setup();
    const { task } = await t.startOnEngine("Ship it");
    await t.wipe();
    // Losing contact turned it off already; the user may have turned it on again since.
    t.services.tasks.update(task.id, { sail: true }, "user");
    await t.replace();

    const after = t.detail(task.id);
    expect(after).toMatchObject({
      hold: { machineId: t.machine.id },
      runOn: t.machine.id,
      status: "in_progress",
      sail: false,
    });
    expect(after.attention).toMatchObject([{ kind: "agent_request" }]);
    expect(after.attentionRequest?.message).toContain("never pushed is gone");
    expect(typed(after.events, "machine_replaced")).toEqual([{ machine: "engine", started: true, sailOff: true }]);
    // Nothing was started on it.
    expect(t.fresh.app.services.sail.runsForTask(task.id, 10)).toEqual([]);
    // The old install, still going somewhere, can't reach the board any more.
    expect(t.services.devices.active(t.devices.engine)).toBe(false);
  });

  it("no longer says that a session on the old install works", async () => {
    const t = await setup();
    const { task } = await t.startOnEngine("Ship it");
    const epic = asOwner(() =>
      t.services.tasks.createEpic({ projectId: task.projectId, title: "Checkout" }, [], "user"),
    );
    const links = [task, epic].map(({ id }, i) => {
      const sessionId = `6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5${i}`;
      const machine = { id: t.machine.instanceId, name: "engine" };
      const agentSession = { harness: "claude-code" as const, sessionId, cwd: "/w", machine };
      const link = t.services.links.add(id, { agentSession }, "claude");
      t.services.links.setSnapshot(link.id, { status: "busy", inApp: false });
      return link.id;
    });
    await t.wipe();
    await t.replace();
    for (const id of links) expect(t.services.links.get(id)).toMatchObject({ snapshot: { status: "unknown" } });
  });

  it("ends the old install's runs, and reads the new one's log from where it was", async () => {
    const t = await setup();
    const { task } = await t.startOnEngine("Ship it");
    const candidate = { taskId: task.id, projectId: t.project.id, dedupeKey: "fix:1", summary: "Fix" };
    const run = t.services.sail.record({ automation: "fix-prs", candidate, dryRun: false })!;
    t.services.sail.start(run.id);
    t.services.sail.keepFromMachine(
      { ...run, id: randomUUID(), dedupeKey: "fix:2", status: "running", startedAt: run.createdAt },
      { id: t.machine.id, name: "engine" },
    );
    t.services.sail.finish(run.id, { status: "succeeded" });
    await t.board.integrations.fleetSync.pump(t.fresh.machine.id);
    const position = t.services.holds.position(t.fresh.machine.id);
    await t.wipe();
    await t.replace();
    const ended = t.services.sail.runsForTask(task.id, 10).find((r) => r.machine?.id === t.machine.id);
    expect(ended).toMatchObject({ status: "failed", error: expect.stringContaining("replaced by a new install") });
    expect(t.services.holds.position(t.machine.id)).toEqual(position);
  });

  it("changes nothing at a second click", async () => {
    const t = await setup();
    const { task } = await t.startOnEngine("Ship it");
    await t.wipe();
    const first = await t.replace();
    t.services.attention.clear(task.id, "user");
    const events = t.detail(task.id).events.length;
    const second = await t.replace();
    expect(second).toMatchObject({ id: first.id, instanceId: first.instanceId, name: "engine" });
    expect(t.detail(task.id).events).toHaveLength(events);
    expect(t.detail(task.id).attentionRequest).toBeNull();
    expect(t.services.devices.active(t.devices.fresh)).toBe(true);
  });
});
