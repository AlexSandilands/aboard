import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FleetResponse, LogbookEntry, Machine } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { createWorktree } from "../../sail/worktrees.ts";
import { defaultRunGit } from "../backup.ts";

// A wiped machine's new install in its place (docs/features/fleet.md#replacing-a-machine), with real git: "engine" was
// wiped, and "engine 2" is what came back. The two are reached over HTTP as the other tests do; their records say they
// connect by themselves, which is all a replace asks.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0).toReversed()) stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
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
    remotes: { "/work/app": "git@github.com:acme/app.git" },
    autoSetUp: false,
    runnerWorktreesDir: worktrees,
    runner: quiet,
  });
  stops.push(pair.stop);
  const { board, runner: engine, machine, sync, link, net } = pair;
  const { services } = board;
  const fresh = await pair.addRunner("engine 2", {
    worktreesDir: join(repo.root, "fresh-worktrees"),
    integrations: quiet,
  });
  const project = services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const copied = {
    id: project.id,
    title: "App",
    remote: "github.com/acme/app",
    remoteUrl: "git@github.com:acme/app.git",
  };
  engine.services.workingCopies.setCheckout(copied, engineRepo);

  /** Has the board take the machine for one that opens its connection, with a credential of its own. */
  const connectsItself = (id: string) => {
    const { instanceId, name, routes } = services.fleet.get(id);
    const { device } = services.devices.add({ kind: "runner", name, instanceId });
    services.fleet.update(id, { routes: [{ kind: "socket", deviceId: device.id }, ...routes] });
    return device.id;
  };
  const devices = { engine: connectsItself(machine.id), fresh: connectsItself(fresh.machine.id) };

  const add = (title: string) => services.tasks.create({ projectId: project.id, title, plan: PLAN });
  const handOver = (id: string) => board.integrations.fleetSync.handOver(id, machine.id, "user");
  /** A task an agent on engine is at work on, with one commit pushed and one that wasn't. */
  const startOnEngine = async (title: string) => {
    const task = add(title);
    await handOver(task.id);
    const worktree = await createWorktree(defaultRunGit, {
      repo: engineRepo,
      root: worktrees,
      taskNumber: task.number,
      runId: randomUUID(),
    });
    const commit = (file: string) => {
      writeFileSync(join(worktree.path, file), "work\n");
      git(worktree.path, "add", file);
      git(worktree.path, "commit", "--quiet", "-m", file);
      return git(worktree.path, "rev-parse", "HEAD");
    };
    const pushed = commit("pushed.txt");
    git(worktree.path, "push", "--quiet", "origin", worktree.branch);
    commit("never-pushed.txt");
    const session = { harness: "claude-code" as const, sessionId: randomUUID(), cwd: worktree.path };
    const there = { id: engine.instanceId, name: "engine" };
    engine.services.links.add(task.id, { agentSession: { ...session, machine: there } }, "claude");
    engine.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    await sync();
    await board.integrations.fleetSync.readBranches(machine.id);
    return { task, worktree, pushed, commit };
  };
  const wipe = async () => {
    await link(false);
    services.disconnects.disconnected(machine.id);
  };
  const replaceWith = (with_: Machine | { id: string; instanceId: string }) =>
    board.request(`/api/fleet/${machine.id}/replace`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ machineId: with_.id, instanceId: with_.instanceId }),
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
  const setUpOnFresh = () => fresh.app.services.workingCopies.setCheckout(copied, freshRepo);
  /** What the board does each time it finds the machine connected. */
  const reachFresh = async () => {
    await board.integrations.fleet.check(machine.id);
    await board.integrations.fleetSync.handOverReplaced(machine.id);
  };
  const detail = (id: string) => services.tasks.detail(id);
  /** Reaches the machine until the task is there: a pass that is on its way already takes another's place. */
  const goesThere = (id: string) =>
    vi.waitFor(
      async () => {
        await reachFresh();
        expect(detail(id).hold?.machineId).toBe(machine.id);
      },
      { timeout: 10_000 },
    );
  const card = async (id: string) =>
    ((await (await board.request("/api/fleet")).json()) as FleetResponse).machines.find((m) => m.id === id)!;
  return {
    board,
    services,
    engine,
    machine,
    fresh,
    repo,
    project,
    devices,
    net,
    link,
    add,
    handOver,
    startOnEngine,
    sync,
    wipe,
    replaceWith,
    replace,
    refused,
    setUpOnFresh,
    reachFresh,
    goesThere,
    detail,
    card,
  };
}

describe("replacing a machine", () => {
  it("gives the new install the old one's name, prefix, note, limits, projects and settings", async () => {
    const t = await setup();
    const { services, machine, fresh } = t;
    services.fleet.update(machine.id, { name: "Big engine", prefix: "B", note: "strong GPU" });
    services.sail.setMachineLimits(machine.id, { maxConcurrent: 1 });
    services.projects.update(t.project.id, { runOn: machine.id });
    const chosen = t.add("Chosen");
    services.tasks.setRunOn(chosen.id, machine.id, "user");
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
    expect(services.projects.get(t.project.id).runOn).toBe(machine.id);
    expect(t.detail(chosen.id)).toMatchObject({ runOn: machine.id, number: chosen.number, status: "planned" });
    expect(t.detail(forFresh.id).runOn).toBe(machine.id);

    // The old install's credential is gone, and the new one's goes by the name.
    expect(services.devices.active(t.devices.engine)).toBe(false);
    expect(services.devices.list().map((d) => [d.id, d.name])).toEqual([[t.devices.fresh, "Big engine"]]);
    await t.board.integrations.fleet.check(machine.id);
    expect((await t.card(machine.id)).connection).toBe("connected");
  });

  it("is refused until it is safe, each time with what to do", async () => {
    const t = await setup();
    const { services, machine, fresh } = t;
    expect((await t.card(fresh.machine.id)).replaces).toMatchObject({ id: machine.id, name: "engine" });
    expect((await t.card(machine.id)).replaces).toBeNull();
    expect(await t.refused()).toContain("wait until it counts as disconnected");
    await t.wipe();
    expect((await t.card(fresh.machine.id)).replaces).toEqual({ id: machine.id, name: "engine", refusal: null });

    t.setUpOnFresh();
    await t.board.integrations.fleet.check(fresh.machine.id);
    const own = t.add("Its own");
    await t.board.integrations.fleetSync.handOver(own.id, fresh.machine.id, "user");
    expect(await t.refused()).toBe(`engine 2 has tasks of its own: #${own.number}. Take them back to the board first.`);
    await t.board.integrations.fleetSync.release(own.id, {}, "user");

    const direct = services.fleet.get(machine.id).routes.filter((r) => r.kind !== "socket");
    const { routes } = services.fleet.get(machine.id);
    services.fleet.update(machine.id, { routes: direct });
    expect(await t.refused()).toContain("This board reaches engine itself");
    services.fleet.update(machine.id, { routes });
    const freshRoutes = services.fleet.get(fresh.machine.id).routes;
    services.fleet.update(fresh.machine.id, { routes: freshRoutes.filter((r) => r.kind !== "socket") });
    expect(await t.refused()).toContain("Only a machine that joined with a code can replace another");
    services.fleet.update(fresh.machine.id, { routes: freshRoutes });

    expect((await t.replaceWith({ id: fresh.machine.id, instanceId: randomUUID() })).status).toBe(409);
    expect((await t.replaceWith({ id: "nobody", instanceId: randomUUID() })).status).toBe(404);
    // Nothing of any refusal stuck.
    expect(services.fleet.list()).toHaveLength(2);
    expect(services.devices.list()).toHaveLength(2);
    await t.replace();
  });

  it("brings back what wasn't started, still set to run there", async () => {
    const t = await setup();
    const task = t.add("Waiting");
    await t.handOver(task.id);
    await t.wipe();
    // Losing contact turned it off already; the user may have turned it on again since.
    t.services.tasks.update(task.id, { sail: true }, "user");
    await t.replace();
    const after = t.detail(task.id);
    expect(after).toMatchObject({ hold: null, runOn: t.machine.id, status: "planned", sail: false, attention: [] });
    expect(after.number).toBe(task.number);
    expect(typed(after.events, "machine_replaced")).toEqual([
      { machine: "engine", started: false, branch: null, sailOff: true },
    ]);
    // It isn't started work: it goes there when it is started, as any other does.
    t.setUpOnFresh();
    await t.reachFresh();
    expect(t.detail(task.id).hold).toBeNull();
  });

  it("hands what was started to the new install once its project is set up there, on a fresh branch", async () => {
    const t = await setup();
    const { task, worktree, pushed, commit } = await t.startOnEngine("Ship it");
    await t.wipe();
    // Losing contact turned it off already; the user may have turned it on again since.
    t.services.tasks.update(task.id, { sail: true }, "user");
    await t.replace();

    const waiting = t.detail(task.id);
    expect(waiting).toMatchObject({ hold: null, runOn: t.machine.id, status: "in_progress", sail: false });
    expect(waiting.attention).toMatchObject([{ kind: "agent_request" }]);
    expect(waiting.attentionRequest?.message).toContain("never pushed is gone");
    expect(waiting.attentionRequest?.message).toContain(worktree.branch);
    expect(typed(waiting.events, "machine_replaced")).toEqual([
      { machine: "engine", started: true, branch: worktree.branch, sailOff: true },
    ]);

    // Not set up there yet: it waits on the board, and says so by staying set to run there.
    await t.reachFresh();
    expect(t.detail(task.id).hold).toBeNull();

    t.setUpOnFresh();
    await t.reachFresh();
    await vi.waitFor(() => expect(t.detail(task.id).hold?.machineId).toBe(t.machine.id), { timeout: 20_000 });
    await t.board.integrations.fleetSync.pump(t.machine.id);
    const after = t.detail(task.id);
    const branch = after.workingBranch!;
    expect(branch).toMatchObject({ from: worktree.branch, base: pushed, retired: [worktree.branch] });
    expect(branch.name).not.toBe(worktree.branch);
    expect(git(t.repo.origin, "rev-parse", `refs/heads/${branch.name}`)).toBe(pushed);
    expect(after).toMatchObject({ sail: false, status: "in_progress" });
    expect(after.attentionRequest?.message).toContain("never pushed is gone");
    // Nothing was started on it.
    expect(t.fresh.app.services.sail.runsForTask(task.id, 10)).toEqual([]);
    expect(after.links.filter((l) => l.kind === "agent_session" || l.kind === "t3_thread")).toHaveLength(1);

    // The old install, still going somewhere, can only push to its own branch, and tells the board nothing.
    const late = commit("late.txt");
    git(worktree.path, "push", "--quiet", "origin", worktree.branch);
    t.engine.services.tasks.addNote(task.id, "Still here", "claude");
    await t.link(true);
    await t.board.integrations.fleetSync.pump(t.machine.id);
    expect(git(t.repo.origin, "rev-parse", `refs/heads/${branch.name}`)).not.toBe(late);
    expect(JSON.stringify(t.detail(task.id).events)).not.toContain("Still here");
    expect(t.services.devices.active(t.devices.engine)).toBe(false);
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
    expect(t.services.holds.position(t.machine.id)).toMatchObject({
      epoch: position.epoch,
      appliedLogId: position.appliedLogId,
      prefix: t.machine.prefix,
    });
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

  it("leaves a waiting task the user put back alone, and still forks whenever it is next handed over", async () => {
    const t = await setup();
    const { task, worktree } = await t.startOnEngine("Ship it");
    await t.wipe();
    await t.replace();
    expect(t.services.holds.replaced(task.id)).toMatchObject({ branch: worktree.branch, handOver: true });
    // Put back and chosen here instead: the new install leaves it alone, though its project is set up there now.
    t.services.tasks.move(task.id, { status: "planned" }, "user");
    t.services.tasks.setRunOn(task.id, null, "user");
    t.setUpOnFresh();
    await t.reachFresh();
    expect(t.detail(task.id).hold).toBeNull();
    await t.board.integrations.fleetSync.handOver(task.id, t.machine.id, "user");
    expect(t.detail(task.id).workingBranch?.from).toBe(worktree.branch);
    expect(t.services.holds.replaced(task.id)).toBeNull();
  });

  it("forks a task taken back from the old install by force before it was replaced, when it is next handed over", async () => {
    const t = await setup();
    const { task, worktree } = await t.startOnEngine("Ship it");
    await t.wipe();
    await t.board.integrations.fleetSync.release(task.id, { force: true }, "user");
    await t.replace();
    expect(t.services.holds.replaced(task.id)).toMatchObject({ branch: worktree.branch, handOver: false });
    t.setUpOnFresh();
    await t.reachFresh();
    expect(t.detail(task.id).hold).toBeNull();
    await t.board.integrations.fleetSync.handOver(task.id, t.machine.id, "user");
    expect(t.detail(task.id).workingBranch?.from).toBe(worktree.branch);
  });

  it.each(["planned", "done"] as const)("still forks a task that was pushed and then %s there", async (status) => {
    const t = await setup();
    const { task, worktree } = await t.startOnEngine("Ship it");
    t.engine.services.tasks.move(task.id, { status }, "claude");
    await t.sync();
    expect(t.detail(task.id)).toMatchObject({ status, hold: { machineId: t.machine.id } });
    await t.wipe();
    await t.replace();
    expect(t.services.holds.replaced(task.id)).toMatchObject({ branch: worktree.branch, handOver: false });
    if (status === "done") t.services.tasks.move(task.id, { status: "in_progress" }, "user");
    t.setUpOnFresh();
    await t.reachFresh();
    expect(t.detail(task.id).hold).toBeNull();
    await t.board.integrations.fleetSync.handOver(task.id, t.machine.id, "user");
    expect(t.detail(task.id).workingBranch?.from).toBe(worktree.branch);
  });

  it("passes over a waiting task in the trash, which goes there once it is restored", async () => {
    const t = await setup();
    const { task: trashed } = await t.startOnEngine("Trashed");
    const { task: other } = await t.startOnEngine("Ship it");
    await t.wipe();
    await t.replace();
    t.services.tasks.delete([trashed.id], {}, "user");
    t.setUpOnFresh();
    await t.goesThere(other.id);
    expect(t.services.holds.replaced(trashed.id)).toMatchObject({ handOver: true });
    t.services.tasks.restore([trashed.id], "user");
    await t.goesThere(trashed.id);
  });

  it("leaves a waiting task here while an agent on the board's computer works on it", async () => {
    const t = await setup();
    const { task } = await t.startOnEngine("Gone on with here");
    const { task: other } = await t.startOnEngine("Ship it");
    await t.wipe();
    await t.replace();
    const agentSession = { harness: "claude-code" as const, sessionId: randomUUID(), cwd: "/work/app" };
    const own = t.services.links.add(task.id, { agentSession }, "claude");
    t.services.links.setSnapshot(own.id, { status: "busy", inApp: false });
    t.setUpOnFresh();
    // The one after it goes, so the pass has been at both.
    await t.goesThere(other.id);
    expect(t.detail(task.id).hold).toBeNull();
    t.services.links.setSnapshot(own.id, { status: "idle", inApp: false });
    await t.goesThere(task.id);
  });
});
