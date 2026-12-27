import { defaultRunGit } from "../integrations/backup/backup.ts";
import { SAIL_START_PLANNED } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asOwner } from "../test/signIn.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import type { Runner, RunnerRequest } from "../sail/types.ts";
import { pickFor } from "./cortex/picking.ts";

// Tasks with a target branch on a machine (docs/features/github-prs.md#target-branches). One from before target branches
// would take such a task for one of the default branch, so it is sent no work that begins on it, and the user is told to
// update it. One that knows them starts nothing from a branch origin no longer has.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const NEEDS_UPDATE = "it doesn't know target branches, so it could start work for develop from the wrong branch";

async function setup() {
  const agents: RunnerRequest[] = [];
  /** The branches origin has lost, as the machine's git hears it. */
  const gone = new Set<string>();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-05T10:05:00.000Z"));
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runner: {
      sailGit: (args, cwd) =>
        args[0] === "ls-remote" && [...gone].some((b) => args.at(-1) === `refs/heads/${b}`)
          ? Promise.resolve({ code: 2, stdout: "", stderr: "" })
          : defaultRunGit(args, cwd),
      runnerHost: {
        logins: {
          find: (command: string) => `/usr/bin/${command}`,
          run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
        },
      },
      sailRunner: {
        start(request) {
          agents.push(request);
          return Promise.resolve({ runner: "headless", result: "Done", output: null });
        },
      } satisfies Runner,
    },
  });
  stops.push(pair.stop);
  const { board, machine, clock, net } = pair;
  const s = board.services;
  clock.now = new Date();
  /** Whether the machine says it knows target branches: an older one never does. */
  const say = async (knows: boolean) => {
    net.rewrite = async (path, res) => {
      if (knows || path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "targetBranch") });
    };
    await board.integrations.fleet.check(machine.id);
  };
  const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
  await pair.setUpFor({ id: project.id, ...COPIED });
  await say(false);
  s.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  asOwner(() => s.projects.update(project.id, { runOn: machine.id }));
  asOwner(() => s.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" }));
  clock.now = new Date(clock.now.getTime() + 60_000);
  vi.setSystemTime(clock.now);
  const task = (targetBranch: string | null) => {
    const made = asOwner(() => s.tasks.create({ projectId: project.id, title: "Ship it", plan: PLAN, targetBranch }));
    asOwner(() => s.tasks.move(made.id, { status: "planned" }, "user"));
    asOwner(() => s.approvals.approve(made.id, s.tasks.summary(made.id).gate?.version ?? ""));
    return made;
  };
  const passes = async () => {
    await board.integrations.sailSettled();
    await pair.sync();
    await board.integrations.sailSettled();
  };
  const handOver = (taskId: string) => asOwner(() => board.integrations.fleetSync.handOver(taskId, machine.id, "user"));
  return { ...pair, s, agents, gone, project, task, say, passes, handOver };
}

describe("a target branch origin no longer has", () => {
  it("starts nothing, and the run and the session say why; back again, the session starts", async () => {
    const { board, runner, s, agents, gone, task, say, passes, handOver } = await setup();
    await say(true);
    gone.add("develop");
    const made = task("develop");
    asOwner(() => s.tasks.update(made.id, { sail: true }, "user"));
    await passes();
    expect(agents).toEqual([]);
    const why = "develop, its target branch, isn't on origin any more";
    expect(s.sail.runsForTask(made.id, 10)[0]).toMatchObject({ status: "failed", error: expect.stringContaining(why) });
    expect(s.tasks.summary(made.id).status).toBe("planned");

    const byHand = task("develop");
    await handOver(byHand.id);
    // A repository now, as the machine's clone would be: a plain folder has no worktree to make.
    await defaultRunGit(["init", "--quiet"], runner.services.workingCopies.checkouts()[0]!.checkout!);
    const prepare = () =>
      board.integrations.remoteWork.prepareSession(byHand.id, {
        taskId: byHand.id,
        harness: "claude-code",
        sessionId: "0b9b8f9e-2a43-4c55-9d3a-6f2c1e7d8a90",
        label: "Implementing",
        workspace: { mode: "new_worktree", baseRef: "origin/develop" },
        actor: "user",
      });
    await expect(prepare()).rejects.toThrow(why);
    // From another branch, picked by hand, it isn't the target's to refuse.
    gone.clear();
    await expect(prepare()).rejects.not.toThrow(why);
  });
});

describe("a machine from before target branches", () => {
  it("still takes a task of the default branch", async () => {
    const { s, agents, task, passes } = await setup();
    const plain = task(null);
    asOwner(() => s.tasks.update(plain.id, { sail: true }, "user"));
    await passes();
    expect(agents.map((a) => a.carriedTask?.id)).toEqual([plain.id]);
  });

  it("isn't given one with a target, by Sail, by hand or on Any machine, and says why; once updated, it is", async () => {
    const { board, machine, s, agents, task, say, passes, handOver } = await setup();
    const made = task("develop");
    asOwner(() => s.tasks.update(made.id, { sail: true }, "user"));
    await passes();
    expect(agents).toEqual([]);
    // Not recorded as a start that failed: it waits for the update.
    expect(s.sail.runsForTask(made.id, 10)).toEqual([]);
    await expect(handOver(made.id)).rejects.toThrow(`${machine.name} needs an update first: ${NEEDS_UPDATE}`);
    expect(pickFor(s, board.integrations.fleet, made.id, new Date())).toMatchObject({
      machineId: null,
      reason: expect.stringContaining(NEEDS_UPDATE),
    });

    await say(true);
    await passes();
    expect(agents.map((a) => a.carriedTask?.targetBranch)).toEqual(["develop"]);
  });

  it("goes by the project's default and an epic's existing branch too, and not by a branch the board made", async () => {
    const { s, project, task, handOver } = await setup();
    const epic = asOwner(() => s.tasks.createEpic({ projectId: project.id, title: "Checkout" }, [], "user"));
    const child = task(null);
    asOwner(() => s.tasks.update(child.id, { epicId: epic.id }, "user"));
    asOwner(() => s.tasks.setDelivery(epic.id, "integration", "develop", "user", { adopted: true, byUser: true }));
    await expect(handOver(child.id)).rejects.toThrow(NEEDS_UPDATE);
    asOwner(() => s.tasks.setDelivery(epic.id, "integration", "epic/1-checkout", "user", { byUser: true }));
    await handOver(child.id);

    const plain = task(null);
    asOwner(() => s.projects.update(project.id, { targetBranch: "develop" }));
    await expect(handOver(plain.id)).rejects.toThrow(NEEDS_UPDATE);
  });

  it("is sent nothing for a task it already has, once the task gets a target", async () => {
    const { board, s, agents, machine, task, passes, handOver } = await setup();
    const made = task(null);
    await handOver(made.id);
    asOwner(() => s.tasks.update(made.id, { targetBranch: "develop", sail: true }, "user", { byUser: true }));
    asOwner(() => s.approvals.approve(made.id, s.tasks.summary(made.id).gate?.version ?? ""));
    await passes();
    expect(agents).toEqual([]);
    const refused = asOwner(() =>
      board.integrations.startSession(
        made.id,
        { harness: "claude-code", mode: "work", prompt: "Go", model: null, workspace: { mode: "current" } },
        "user",
      ),
    );
    await expect(refused).rejects.toThrow(`${machine.name} needs an update first: ${NEEDS_UPDATE}`);
  });
});
