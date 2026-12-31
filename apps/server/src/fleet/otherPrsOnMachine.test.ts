import { ANY_MACHINE, SAIL_REVIEW_PRS, type RepoPrReviewVerdict } from "@repo/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { otherPrsPolled, resetOtherPrsPolls } from "../sail/automations/repoPrs.ts";
import type { Runner, RunnerRequest } from "../sail/types.ts";
import type { PostReviewInput, RepoPr } from "../integrations/git/gitHost.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../integrations/git/gitHosts.ts";
import { leaveUnplaced } from "../test/unplaced.ts";

// Other people's PRs in a cloud server's projects (docs/features/cortex.md#other-peoples-pull-requests, ADR 0044): the
// server reads them and posts what Sail decided, and the review's agent runs on the machine picked for it.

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
  /** What happens while the host reads the PR once more, just before it posts a review. */
  const posting: { meanwhile: (() => unknown) | null } = { meanwhile: null };
  /** What happens while the host reads the PR's id, just before it posts a comment. */
  const commenting: { meanwhile: (() => unknown) | null } = { meanwhile: null };
  let id = 900;
  const change = (number: number, next: Partial<RepoPr>) => pulls.set(number, { ...pulls.get(number)!, ...next });
  const host: GitHostActions = {
    ...NO_GIT_HOSTS,
    ownAccounts: async () => ["me"],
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
      // As GitHub's host does: it reads the PR's head, then asks before it sends the review.
      await posting.meanwhile?.();
      input.beforePost?.();
      reviews.push({ ...input, number });
      const url = `https://github.com/acme/app/pull/${number}#pullrequestreview-${reviews.length}`;
      return { id: reviews.length, url, headOid: pulls.get(number)!.headOid, folded: 0 };
    },
    postComment: async ({ number }, body, beforePost) => {
      await commenting.meanwhile?.();
      beforePost?.();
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
  return { host, pulls, change, reviews, comments, read, posting, commenting };
}

/** `everywhere` switches it on for the board, so every machine has the setting, whether or not it has the project. */
async function setup(config: Record<string, unknown> = {}, { everywhere = false }: { everywhere?: boolean } = {}) {
  const hub = github();
  const answer = {
    verdict: { decision: "approve", summary: "Does what it says.", issues: [] } as RepoPrReviewVerdict,
    /** What happens while the reviewer runs, before it answers. */
    meanwhile: null as (() => unknown) | null,
  };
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
        await answer.meanwhile?.();
        return { runner: "headless", result: null, output: answer.verdict };
      },
    } satisfies Runner,
  });
  const asked: RunnerRequest[] = [];
  const onServer: RunnerRequest[] = [];
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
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
  it("are read by the server and reviewed on the project's machine, by nobody while it has none", async () => {
    const { board, runner, machine, project, hub, asked, runOn, pass, runs } = await setup();
    leaveUnplaced(board.services, project.id);
    await pass(board);
    expect(asked).toEqual([]);
    expect(runs()).toEqual([]);

    runOn(machine.id);
    await pass(board);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      access: "read-only",
      isolated: true,
      repo: runner.services.projects.list()[0]!.workspaceRoot,
      checkout: { branch: "feat/42" },
    });
    // The server posts it, with its own login (ADR 0044).
    expect(hub.reviews).toMatchObject([{ number: 42, event: "approve" }]);
    expect(runs()).toMatchObject([{ status: "succeeded", sentTo: { id: machine.id }, machine: null }]);

    // With no machine again, nothing is reviewed.
    hub.change(42, { headOid: NEXT_HEAD });
    runOn(null);
    await pass(board);
    expect(asked).toHaveLength(1);
  });

  it("are no machine's own to read or review, though it is on everywhere", async () => {
    const { board, runner, machine, hub, asked, runOn, pass, sync } = await setup({}, { everywhere: true });
    runOn(machine.id);
    await sync();
    await pass(runner);
    expect([hub.read.lists, asked.length]).toEqual([0, 0]);
    await pass(board);
    expect([hub.read.lists, asked.length]).toEqual([1, 1]);
  });

  it("leaves a PR alone that a task works on", async () => {
    const { board, machine, hub, asked, project, runOn, pass } = await setup();
    asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Ours",
        links: [{ value: "https://github.com/acme/app/pull/42" }],
      }),
    );
    hub.pulls.set(43, pull(43));
    runOn(machine.id);
    await pass(board);
    expect(hub.reviews.map((r) => r.number)).toEqual([43]);
    expect(asked).toHaveLength(1);
  });

  it("shows a PR ready for approval until it is dealt with", async () => {
    const { board, machine, hub, runOn, pass, waiting } = await setup({ otherApprove: false });
    runOn(machine.id);
    await pass(board);
    expect(waiting()).toMatchObject([{ pr: "acme/app#42", author: "alice", title: "Change 42" }]);
    const notice = () => board.services.notifications.list().items.filter((n) => n.kind === "pr_ready");
    expect(notice()).toMatchObject([{ title: "Ready for your approval: acme/app#42", readAt: null }]);

    // Approved on GitHub.
    hub.change(42, { latestReviews: [{ author: ME, state: "APPROVED", body: "LGTM" }] });
    await pass(board);
    expect(waiting()).toEqual([]);
    expect(notice()[0]?.readAt).not.toBeNull();
  });

  it("makes the hand-off task once, and closes it when Sail approves after all", async () => {
    const { board, machine, hub, answer, runOn, pass, handOffs } = await setup();
    runOn(machine.id);
    answer.verdict = ESCALATE;
    await pass(board);
    const [task] = handOffs();
    expect(handOffs()).toHaveLength(1);
    expect(task).toMatchObject({ title: "Review PR #42: Change 42", manual: true, hold: null });
    // A task for the user, so nothing on it waits for a yes.
    expect(task!.gate).toMatchObject({ needed: false });
    expect(task!.attentionRequest).toMatchObject({ message: "PR #42: it drops SQLite" });
    expect(board.services.tasks.detail(task!.id).description).toContain("- [ ] src/db.ts");

    // Handed over again for the same reason: a note, not a second task.
    const later = new Date(Date.now() - 30 * 60_000).toISOString();
    hub.change(42, {
      headOid: NEXT_HEAD,
      commits: [...hub.pulls.get(42)!.commits, { oid: NEXT_HEAD, committedDate: later, parents: 1 }],
    });
    await pass(board);
    expect(hub.comments).toHaveLength(2);
    expect(handOffs()).toHaveLength(1);

    answer.verdict = { decision: "approve", summary: "Back on SQLite.", issues: [] };
    const last = "c".repeat(40);
    hub.change(42, {
      headOid: last,
      commits: [...hub.pulls.get(42)!.commits, { oid: last, committedDate: later, parents: 1 }],
    });
    await pass(board);
    expect(hub.reviews).toMatchObject([{ event: "approve" }]);
    expect(handOffs()).toMatchObject([{ status: "done", attentionRequest: null }]);
  });

  it("goes on from where it was on another machine, and on Any machine picks one for each review", async () => {
    const { board, machine, hub, asked, project, runOn, pass, waiting, addRunner, machineOverrides, runs } =
      await setup({ otherApprove: false });
    const second: RunnerRequest[] = [];
    const spare = await addRunner("spare", { integrations: machineOverrides(second) });
    const root = mkdtempSync(join(tmpdir(), "other-prs-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    spare.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    await spare.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(spare.machine.id);
    runOn(machine.id);
    await pass(board);
    expect(waiting()).toHaveLength(1);

    runOn(spare.machine.id);
    await pass(board);
    // Nothing is reviewed again, and the PR still waits.
    expect([asked.length, second.length]).toEqual([1, 0]);
    expect(waiting()).toHaveLength(1);

    runOn(ANY_MACHINE);
    const later = new Date(Date.now() - 30 * 60_000).toISOString();
    hub.change(42, {
      headOid: NEXT_HEAD,
      commits: [...hub.pulls.get(42)!.commits, { oid: NEXT_HEAD, committedDate: later, parents: 1 }],
    });
    await pass(board);
    expect(asked.length + second.length).toBe(2);
    expect(runs()[0]!.sentTo).not.toBeNull();

    hub.change(42, { state: "merged" });
    await pass(board);
    expect(waiting()).toEqual([]);
  });

  it("wait while the machine can't be reached, and are reviewed once it can be", async () => {
    const { board, machine, hub, runOn, pass, link, asked } = await setup();
    runOn(machine.id);
    await link(false);
    await pass(board);
    expect([asked.length, hub.reviews.length]).toEqual([0, 0]);
    await link(true);
    await pass(board);
    expect([asked.length, hub.reviews.length]).toEqual([1, 1]);
  });

  it("posts no approval once the owner switched approving off while the review ran", async () => {
    const { board, machine, hub, asked, answer, project, runOn, pass } = await setup();
    runOn(machine.id);
    answer.meanwhile = () =>
      asOwner(() =>
        board.services.sail.setScope("project", project.id, SAIL_REVIEW_PRS, {
          mode: "on",
          config: { otherPrs: true, otherAuthors: "alice", otherApprove: false },
        }),
      );
    await pass(board);
    expect(asked).toHaveLength(1);
    expect(hub.reviews.map((r) => r.event)).not.toContain("approve");
  });

  it("posts nothing on a PR linked to a task while the review ran", async () => {
    const { board, machine, hub, asked, answer, project, runOn, pass } = await setup();
    runOn(machine.id);
    answer.meanwhile = () =>
      asOwner(() =>
        board.services.tasks.create({
          projectId: project.id,
          title: "Ours",
          links: [{ value: "https://github.com/acme/app/pull/42" }],
        }),
      );
    await pass(board);
    expect(asked).toHaveLength(1);
    expect(hub.reviews).toEqual([]);
  });

  it("heeds the owner's /sail stop when the server reads the PR as its GitHub App", async () => {
    const { board, machine, hub, asked, answer, runOn, pass } = await setup();
    // As the app reads it: the viewer is the app, and the owner is who steers it.
    hub.change(42, { viewer: "review-app[bot]", owners: [ME] });
    runOn(machine.id);
    answer.meanwhile = () =>
      hub.change(42, {
        comments: [
          {
            author: ME,
            body: "/sail stop",
            id: 901,
            nodeId: "IC_901",
            url: "https://github.com/acme/app/pull/42#issuecomment-901",
            createdAt: new Date().toISOString(),
            editedAt: null,
          },
        ],
      });
    await pass(board);
    expect(asked).toHaveLength(1);
    expect(hub.reviews).toEqual([]);
  });
  it("posts nothing once Sail was paused or put in Preview while the review ran", async () => {
    for (const change of ["pause", "preview"] as const) {
      const { board, machine, project, hub, asked, answer, runOn, pass } = await setup();
      runOn(machine.id);
      answer.meanwhile = () =>
        asOwner(() =>
          change === "pause"
            ? board.services.sail.setPaused(true)
            : board.services.sail.setScope("project", project.id, SAIL_REVIEW_PRS, { mode: "preview" }),
        );
      await pass(board);
      expect([change, asked.length, hub.reviews]).toEqual([change, 1, []]);
    }
  });

  it("posts no approval once the owner switched approving off while GitHub was read before posting", async () => {
    const { board, machine, hub, asked, project, runOn, pass } = await setup();
    runOn(machine.id);
    hub.posting.meanwhile = () =>
      asOwner(() =>
        board.services.sail.setScope("project", project.id, SAIL_REVIEW_PRS, {
          mode: "on",
          config: { otherPrs: true, otherAuthors: "alice", otherApprove: false },
        }),
      );
    await pass(board);
    expect(asked).toHaveLength(1);
    expect(hub.reviews).toEqual([]);
  });

  it("posts no approval once the owner made a file it touches sensitive while GitHub was read before posting", async () => {
    const { board, machine, hub, asked, project, runOn, pass } = await setup();
    runOn(machine.id);
    hub.posting.meanwhile = () =>
      asOwner(() =>
        board.services.sail.setScope("project", project.id, SAIL_REVIEW_PRS, {
          mode: "on",
          config: { otherPrs: true, otherAuthors: "alice", otherApprove: true, otherSensitivePaths: "src/" },
        }),
      );
    await pass(board);
    expect(asked).toHaveLength(1);
    expect(hub.reviews).toEqual([]);
  });

  it("posts no hand-off once Sail was paused while GitHub was read before commenting", async () => {
    const { board, machine, hub, asked, answer, runOn, pass } = await setup();
    runOn(machine.id);
    answer.verdict = ESCALATE;
    hub.commenting.meanwhile = () => asOwner(() => board.services.sail.setPaused(true));
    await pass(board);
    expect(asked).toHaveLength(1);
    expect(hub.comments).toEqual([]);
  });

  it("leaves the owner's own PR alone when the server reads it as its GitHub App", async () => {
    const { machine, hub, asked, runOn, pass, board } = await setup({ otherAuthors: `alice, ${ME}` });
    hub.change(42, { author: ME, viewer: "review-app[bot]", owners: [ME] });
    runOn(machine.id);
    await pass(board);
    expect(asked).toEqual([]);
    expect(hub.reviews).toEqual([]);
  });
});
