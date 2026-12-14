import { SAIL_REVIEW_PRS, type RepoPrReviewVerdict } from "@repo/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import { otherPrsPolled, resetOtherPrsPolls } from "../../sail/automations/repoPrs.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import type { PostReviewInput, RepoPr } from "../gitHost.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../gitHosts.ts";

// Other people's PRs in a cloud server's projects (docs/features/cortex.md#other-peoples-pull-requests): the project's
// machine reviews them, and what needs the user is on the server.

const stops: Array<() => void> = [];
beforeEach(() => resetOtherPrsPolls());
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

type Pair = Awaited<ReturnType<typeof createBoardAndRunner>>;

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const ME = "owner";
const hourAgo = () => new Date(Date.now() - 60 * 60_000).toISOString();
const HEAD = "a".repeat(40);
const NEXT_HEAD = "b".repeat(40);

const pull = (number: number): RepoPr => ({
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  title: `Change ${number}`,
  author: "alice",
  draft: false,
  state: "open",
  headOid: HEAD,
  headRef: `feat/${number}`,
  baseRef: "main",
  isCrossRepository: false,
  viewer: ME,
  closingIssues: [5],
  referencingIssues: [],
  files: { total: 1, paths: ["src/thing.ts"] },
  commits: [{ oid: HEAD, committedDate: hourAgo(), parents: 1 }],
  checks: { pending: [], failing: [], missing: [], latestAt: hourAgo() },
  latestReviews: [],
  reviews: [],
  comments: [],
  threads: [],
  dismissals: [],
});

/** GitHub as every machine sees it: the repository's PRs, and what was posted on them. */
function github() {
  const pulls = new Map([[42, pull(42)]]);
  const reviews: Array<PostReviewInput & { number: number }> = [];
  const comments: Array<{ number: number; body: string }> = [];
  const read = { lists: 0 };
  let id = 900;
  const change = (number: number, next: Partial<RepoPr>) => pulls.set(number, { ...pulls.get(number)!, ...next });
  const host: GitHostActions = {
    ...NO_GIT_HOSTS,
    listOpenPrs: async () => {
      read.lists += 1;
      return [...pulls.values()]
        .filter((pr) => pr.state === "open")
        .map(({ number, author, draft }) => ({ number, author, draft }));
    },
    readRepoPr: async ({ number }) => pulls.get(number)!,
    unchangedSince: async () => false,
    prHead: async ({ number }) => pulls.get(number)!.headOid,
    postReview: async ({ number }, input) => {
      reviews.push({ ...input, number });
      const url = `https://github.com/acme/app/pull/${number}#pullrequestreview-${reviews.length}`;
      return { id: reviews.length, url, headOid: pulls.get(number)!.headOid, folded: 0 };
    },
    postComment: async ({ number }, body) => {
      id += 1;
      comments.push({ number, body });
      const posted = { id, nodeId: `IC_${id}`, url: `https://github.com/acme/app/pull/${number}#issuecomment-${id}` };
      const at = new Date().toISOString();
      const comment = { ...posted, author: ME, body, createdAt: at, editedAt: null };
      change(number, { comments: [...pulls.get(number)!.comments, comment] });
      return posted;
    },
    editComment: async (_host, nodeId, body) => {
      comments.push({ number: 0, body });
      return { id: Number(nodeId.slice(3)), nodeId, url: `https://github.com/acme/app#${nodeId}` };
    },
  };
  return { host, pulls, change, reviews, comments, read };
}

/** `everywhere` switches it on for the board, so every machine has the setting, whether or not it has the project. */
async function setup(
  config: Record<string, unknown> = {},
  { everywhere = false, atHome = false }: { everywhere?: boolean; atHome?: boolean } = {},
) {
  const hub = github();
  const answer = { verdict: { decision: "approve", summary: "Does what it says.", issues: [] } as RepoPrReviewVerdict };
  const machineOverrides = (asked: RunnerRequest[]) => ({
    runnerHost: {
      logins: {
        find: (command: string) => `/usr/bin/${command}`,
        run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
      },
    },
    sailGitHosts: hub.host,
    sailGit: (args: readonly string[]) =>
      Promise.resolve({ code: 0, stdout: args[0] === "remote" ? `${COPIED.remoteUrl}\n` : "", stderr: "" }),
    sailRunner: {
      async start(request) {
        asked.push(request);
        return { runner: "headless", result: null, output: answer.verdict };
      },
    } satisfies Runner,
  });
  const asked: RunnerRequest[] = [];
  const onServer: RunnerRequest[] = [];
  const pair = await createBoardAndRunner({
    ...(atHome ? {} : { boardRole: "cortex" as const }),
    board: machineOverrides(onServer),
    runner: machineOverrides(asked),
  });
  stops.push(pair.stop);
  const { board, machine, clock, setUpFor } = pair;
  clock.now = new Date();
  const project = board.services.projects.create({ title: "App", repository: COPIED.remote });
  await setUpFor({ id: project.id, ...COPIED });
  await board.integrations.fleet.check(machine.id);
  board.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  asOwner(() =>
    board.services.sail.setScope(everywhere ? "board" : "project", everywhere ? null : project.id, SAIL_REVIEW_PRS, {
      mode: "on",
      config: { otherPrs: true, otherAuthors: "alice", otherApprove: true, ...config },
    }),
  );
  const runOn = (machineId: string | null) =>
    asOwner(() => board.services.projects.update(project.id, { runOn: machineId }));
  /** Each server reads the repository afresh, acts on what it found, and the server's round brings it home. */
  const pass = async (...servers: Array<Pair["runner"]>) => {
    resetOtherPrsPolls();
    for (const server of servers) await server.integrations.sailSettled();
    await otherPrsPolled();
    for (const server of servers) await server.integrations.sailSettled();
  };
  return {
    ...pair,
    hub,
    answer,
    asked,
    onServer,
    machineOverrides,
    project,
    runOn,
    pass,
    waiting: () => board.services.sail.overview().needsYou.filter((n) => n.kind === "pr_approval"),
    handOffs: () => board.services.tasks.summaries({ projectId: project.id }).filter((t) => t.manual),
    runs: () => board.services.sail.automationRunsForProject(SAIL_REVIEW_PRS, project.id),
  };
}

const ESCALATE: RepoPrReviewVerdict = {
  decision: "escalate",
  summary: "Swaps the database.",
  issues: [],
  escalation: { reason: "departure", why: "it drops SQLite", checklist: ["src/db.ts"] },
};

describe("other people's PRs in a cloud server's project", () => {
  it("are reviewed by the project's machine, and by nobody while it has none", async () => {
    const { board, runner, machine, hub, asked, onServer, runOn, pass, sync, runs } = await setup();
    await sync();
    await pass(board, runner);
    expect([asked.length, onServer.length]).toEqual([0, 0]);

    runOn(machine.id);
    await sync();
    await pass(board, runner);
    expect([asked.length, onServer.length]).toEqual([1, 0]);
    expect(asked[0]).toMatchObject({
      access: "read-only",
      untrustedInput: true,
      repo: runner.services.projects.list()[0]!.workspaceRoot,
    });
    expect(hub.reviews).toMatchObject([{ number: 42, event: "approve" }]);
    await sync();
    expect(runs()).toMatchObject([{ status: "succeeded", machine: { id: machine.id }, costUsd: null }]);

    // Switched off for the project, it is the machine's no more.
    hub.change(42, { headOid: NEXT_HEAD });
    runOn(null);
    await sync();
    await pass(board, runner);
    expect(asked).toHaveLength(1);
  });

  it("leaves a PR alone that a task the machine knows nothing of works on", async () => {
    const { board, runner, machine, hub, asked, project, runOn, pass, sync } = await setup();
    asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Ours",
        links: [{ value: "https://github.com/acme/app/pull/42" }],
      }),
    );
    hub.pulls.set(43, pull(43));
    runOn(machine.id);
    await sync();
    await pass(runner);
    expect(hub.reviews.map((r) => r.number)).toEqual([43]);
    expect(asked).toHaveLength(1);
  });

  it("shows a PR ready for approval on the server until it is dealt with", async () => {
    const { board, runner, machine, hub, runOn, pass, sync, waiting } = await setup({ otherApprove: false });
    runOn(machine.id);
    await sync();
    await pass(runner);
    expect(waiting()).toEqual([]);
    await sync();
    expect(waiting()).toMatchObject([{ pr: "acme/app#42", author: "alice", title: "Change 42" }]);
    const notice = () => board.services.notifications.list().items.filter((n) => n.kind === "pr_ready");
    expect(notice()).toMatchObject([{ title: "Ready for your approval: acme/app#42", readAt: null }]);

    // Approved on GitHub.
    hub.change(42, { latestReviews: [{ author: ME, state: "APPROVED", body: "LGTM" }] });
    await pass(runner);
    await sync();
    expect(waiting()).toEqual([]);
    expect(notice()[0]?.readAt).not.toBeNull();
  });

  it("makes the hand-off task on the server, once, and closes it when Sail approves after all", async () => {
    const { board, runner, machine, hub, answer, runOn, pass, sync, handOffs } = await setup();
    runOn(machine.id);
    answer.verdict = ESCALATE;
    await sync();
    await pass(runner);
    await sync();
    const [task] = handOffs();
    expect(handOffs()).toHaveLength(1);
    expect(task).toMatchObject({ title: "Review PR #42: Change 42", manual: true, hold: null });
    // A task for the user, so nothing on it waits for a yes.
    expect(task!.gate).toMatchObject({ needed: false });
    expect(task!.attentionRequest).toMatchObject({ message: "PR #42: it drops SQLite" });
    expect(board.services.tasks.detail(task!.id).description).toContain("- [ ] src/db.ts");
    // It is the server's: the machine has no copy.
    expect(runner.services.tasks.summaries({}).filter((t) => t.manual)).toEqual([]);

    // Handed over again for the same reason: a note, not a second task.
    const later = new Date(Date.now() - 30 * 60_000).toISOString();
    hub.change(42, {
      headOid: NEXT_HEAD,
      commits: [...hub.pulls.get(42)!.commits, { oid: NEXT_HEAD, committedDate: later, parents: 1 }],
    });
    await pass(runner);
    await sync();
    expect(hub.comments).toHaveLength(2);
    expect(handOffs()).toHaveLength(1);

    answer.verdict = { decision: "approve", summary: "Back on SQLite.", issues: [] };
    const last = "c".repeat(40);
    hub.change(42, {
      headOid: last,
      commits: [...hub.pulls.get(42)!.commits, { oid: last, committedDate: later, parents: 1 }],
    });
    await pass(runner);
    await sync();
    expect(hub.reviews).toMatchObject([{ event: "approve" }]);
    expect(handOffs()).toMatchObject([{ status: "done", attentionRequest: null }]);
  });

  it("goes on from where the last machine was when the project moves to another", async () => {
    const { board, runner, machine, hub, asked, project, runOn, pass, sync, waiting, addRunner, machineOverrides } =
      await setup({ otherApprove: false });
    const second: RunnerRequest[] = [];
    const spare = await addRunner("spare", { integrations: machineOverrides(second) });
    const root = mkdtempSync(join(tmpdir(), "other-prs-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    spare.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    spare.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(spare.machine.id);
    const spareSync = () => board.integrations.fleetSync.pump(spare.machine.id);
    runOn(machine.id);
    await sync();
    await pass(runner);
    await sync();
    expect(waiting()).toHaveLength(1);

    runOn(spare.machine.id);
    await sync();
    await sync();
    await spareSync();
    await pass(runner, spare.app);
    await spareSync();
    // Nothing is reviewed again, and the PR still waits.
    expect([asked.length, second.length]).toEqual([1, 0]);
    expect(waiting()).toHaveLength(1);

    // Merged: the machine that has the project now says so.
    hub.change(42, { state: "merged" });
    await pass(runner, spare.app);
    await spareSync();
    expect(waiting()).toEqual([]);
  });

  it("are read by no machine that doesn't have the project, though it is on everywhere", async () => {
    const { runner, machine, hub, asked, runOn, pass, sync } = await setup({}, { everywhere: true });
    await sync();
    await pass(runner);
    expect([hub.read.lists, asked.length]).toEqual([0, 0]);
    runOn(machine.id);
    await sync();
    await pass(runner);
    expect([hub.read.lists, asked.length]).toEqual([1, 1]);
  });

  it("are read by no machine of a board at home, which reviews them itself", async () => {
    const { runner, hub, asked, pass, sync } = await setup({}, { everywhere: true, atHome: true });
    await sync();
    await pass(runner);
    expect([hub.read.lists, asked.length]).toEqual([0, 0]);
  });

  it("keeps one waiting that the next machine found, whatever the last one knows", async () => {
    const { board, runner, machine, hub, project, runOn, pass, sync, waiting, addRunner, machineOverrides } =
      await setup({ otherApprove: false }, { everywhere: true });
    const second: RunnerRequest[] = [];
    const spare = await addRunner("spare", { integrations: machineOverrides(second) });
    const root = mkdtempSync(join(tmpdir(), "other-prs-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    spare.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    spare.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(spare.machine.id);
    const spareSync = () => board.integrations.fleetSync.pump(spare.machine.id);
    runOn(machine.id);
    await sync();
    await pass(runner);
    await sync();
    expect(waiting()).toHaveLength(1);

    runOn(spare.machine.id);
    await sync();
    await sync();
    await spareSync();
    const later = new Date(Date.now() - 30 * 60_000).toISOString();
    hub.change(42, {
      headOid: NEXT_HEAD,
      commits: [...hub.pulls.get(42)!.commits, { oid: NEXT_HEAD, committedDate: later, parents: 1 }],
    });
    await pass(spare.app);
    await spareSync();
    expect(second).toHaveLength(1);
    expect(waiting()).toHaveLength(1);

    await pass(runner);
    await sync();
    expect(waiting()).toHaveLength(1);

    // Nor does the server take the last machine's word for it.
    const { taskId: _taskId, ...state } = board.services.repoPrReviews.get("github.com", "acme/app", 42)!;
    const gone = { state: { ...state, readySince: null }, closes: null, handoff: null };
    board.services.repoPrReviews.keepFromMachine(gone, machine.id);
    expect(waiting()).toHaveLength(1);
    board.services.repoPrReviews.keepFromMachine(gone, spare.machine.id);
    expect(waiting()).toEqual([]);
  });

  it("keeps reviewing while the server can't be reached, and tells it once it can", async () => {
    const { runner, machine, hub, runOn, pass, sync, link, waiting } = await setup({ otherApprove: false });
    runOn(machine.id);
    await sync();
    await link(false);
    await pass(runner);
    expect(hub.comments).toHaveLength(1);
    expect(waiting()).toEqual([]);
    await link(true);
    await sync();
    expect(waiting()).toHaveLength(1);
  });
});
