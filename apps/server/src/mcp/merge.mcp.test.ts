import { asOwner } from "../test/signIn.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { checkChoice, checkFlags, clockTime, MOCKUP_FIRST_WORK, NO_CHECKS_WAIT_MS, PICK_STEP } from "@repo/contracts";
import { createFakeGithub, fakePr, type FakePr } from "../test/fakeGithub.ts";
import { createFakeGithubApp } from "../test/fakeGithubApp.ts";
import { createTestHarness } from "../test/harness.ts";
import { WORKFLOW_REFUSED } from "../integrations/git/prMerge.ts";
import { holdOnMachine, ownersTask } from "../test/tasks.ts";

type Harness = ReturnType<typeof createTestHarness>;

async function connect(h: Harness) {
  const client = new Client({ name: "orchestrator", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  return client;
}

const PR_URL = "https://github.com/o/r/pull/7";
const failing = {
  commits: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: { nodes: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }] },
          },
        },
      },
    ],
  },
};

describe("merge_task_pr", () => {
  let h: Harness;
  let gh: ReturnType<typeof createFakeGithub>;
  let github: ReturnType<typeof createFakeGithubApp>;
  let agent: Client;

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await agent.callTool({ name, arguments: args })) as CallToolResult;
    return {
      isError: result.isError === true,
      text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"),
    };
  };

  /** A task in Review with PR #7 linked and polled as GitHub has it, auto-merge set as given. */
  const reviewTask = async (opts: { autoMerge?: boolean | null; mockupFirst?: boolean; pr?: Partial<FakePr> } = {}) => {
    const s = h.services;
    gh.prs.set("o/r#7", fakePr(opts.pr));
    const project = s.projects.list()[0] ?? s.projects.create({ title: "Alpha", repository: "github.com/o/r" });
    const task = ownersTask(s, {
      projectId: project.id,
      title: "Add the thing",
      plan: { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] },
      links: [{ value: PR_URL }],
      ...(opts.autoMerge !== undefined ? { autoMerge: opts.autoMerge } : {}),
      ...(opts.mockupFirst ? { mockupFirst: true } : {}),
    });
    s.tasks.update(task.id, { autoReview: false }, "user");
    s.tasks.move(task.id, { status: "review" }, "agent");
    await refresh(task.id);
    return task;
  };
  const linkOf = (taskId: string) => h.services.tasks.summary(taskId).links.find((l) => l.kind === "pr")!;
  const refresh = (taskId: string) => h.integrations.refreshLink(linkOf(taskId).id);
  const merges = () => gh.mutations.filter((m) => m.operation === "MergePullRequest");

  beforeEach(async () => {
    gh = createFakeGithub();
    // A Cortex reaches GitHub through its app (ADR 0034), installed on the repository with the rights to merge.
    github = createFakeGithubApp({ owner: "o", api: gh.fetch });
    h = createTestHarness({ integrations: { githubFetch: github.fetch } });
    const app = h.integrations.githubApp!;
    const start = app.start("http://127.0.0.1:4317");
    await app.finish(github.issueCode(), new URL(start.action).searchParams.get("state")!);
    github.install({ id: 1, account: "o", repositories: ["r"] });
    agent = await connect(h);
  });
  afterEach(async () => {
    await agent.close();
    h.db.close();
  });

  it("merges nothing for a task in a project with no repository, whichever way its PR got there", async () => {
    const s = h.services;
    const refusal = "PR #7 is in github.com/o/r, but the task's project, General, has no repository";
    // Moved there before its PR was linked, when nothing tells the move takes it out of its repository's rules.
    const task = await reviewTask({ autoMerge: true });
    const general = s.projects.general();
    s.links.remove(linkOf(task.id).id, "agent");
    asOwner(() => s.tasks.update(task.id, { projectId: general.id }, "user", { byUser: true }));
    s.links.add(task.id, { value: PR_URL }, "agent");
    await refresh(task.id);
    const moved = await call("merge_task_pr", { task: task.id });
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain(refusal);
    // Made there.
    s.links.remove(linkOf(task.id).id, "agent");
    const made = ownersTask(s, {
      projectId: general.id,
      title: "Another thing",
      plan: { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] },
      links: [{ value: PR_URL }],
      autoMerge: true,
    });
    s.tasks.update(made.id, { autoReview: false }, "user");
    s.tasks.move(made.id, { status: "review" }, "agent");
    await refresh(made.id);
    expect((await call("merge_task_pr", { task: made.id })).text).toContain(refusal);
    expect(merges()).toEqual([]);
  });

  it("merges a reviewed, green PR into the default branch when auto-merge is on, and the task goes Done", async () => {
    const task = await reviewTask({ autoMerge: true });
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(false);
    expect(result.text).toContain(`Merged PR #7 (${PR_URL}) into main with a squash merge.`);
    expect(merges()).toEqual([
      {
        operation: "MergePullRequest",
        input: {
          pullRequestId: "PR_o/r#7",
          mergeMethod: "SQUASH",
          expectedHeadOid: "head-1",
          // The board's own squash message: the PR title and its one commit, which has no body.
          commitHeadline: "Add poller (#7)",
          commitBody: "",
        },
      },
    ]);
    const after = h.services.tasks.summary(task.id);
    expect(after.status).toBe("done");
    expect(after.lastNote?.text).toMatch(/Merged PR #7 into main \(squash\) with merge_task_pr/);
  });

  it("refuses while an agent is at work on the task or another merge of it is going, and says which", async () => {
    const task = await reviewTask({ autoMerge: true });
    const sessionId = crypto.randomUUID();
    const session = h.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId, cwd: "/work/alpha" } },
      "agent",
    );
    h.services.links.setSnapshot(session.id, { status: "busy", inApp: false });
    const busy = await call("merge_task_pr", { task: `#${task.number}` });
    expect(busy.isError).toBe(true);
    expect(busy.text).toContain(
      `Didn't merge #${task.number}'s pull request: An agent is at work on #${task.number} (a Claude Code session; ` +
        `if that is you, call again with self set to every id you linked yourself by: your session id and, in T3 ` +
        `Code, your thread id); merge it once that has finished`,
    );
    // The refusal says what kind of agent it is, never its id, so another agent has nothing to copy into self.
    expect(busy.text).not.toContain(sessionId);
    // Somebody else's id doesn't make that session the caller's.
    const other = await call("merge_task_pr", { task: `#${task.number}`, self: [crypto.randomUUID()] });
    expect(other.isError).toBe(true);
    expect(merges()).toEqual([]);

    h.services.links.setSnapshot(session.id, { status: "not_running", inApp: false });
    const release = h.services.mergeClaims.claim(task.id, "the Merge button", `#${task.number}`);
    const claimed = await call("merge_task_pr", { task: `#${task.number}` });
    expect(claimed.text).toContain("already being merged by the Merge button");
    expect(merges()).toEqual([]);
    release();
    expect((await call("merge_task_pr", { task: `#${task.number}` })).isError).toBe(false);
  });

  it("merges for the task's own agent, which is mid-turn while it asks, once it names itself", async () => {
    const task = await reviewTask({ autoMerge: true });
    const sessionId = crypto.randomUUID();
    const own = h.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId, cwd: "/work/alpha" } },
      "agent",
    );
    h.services.links.setSnapshot(own.id, { status: "busy", inApp: false });
    const result = await call("merge_task_pr", { task: `#${task.number}`, self: [sessionId.toUpperCase()] });
    expect(result.isError).toBe(false);
    expect(merges()).toHaveLength(1);
  });

  it("leaves out every link the caller names: an agent in T3 Code is its thread and its CLI session", async () => {
    const task = await reviewTask({ autoMerge: true });
    const sessionId = crypto.randomUUID();
    const session = h.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId, cwd: "/work/alpha" } },
      "agent",
    );
    h.services.links.setSnapshot(session.id, { status: "busy", inApp: false });
    // Linked a moment ago and not yet read, so it counts as working too.
    const thread = h.services.links.add(
      task.id,
      { t3Thread: { environmentId: "env-1", threadId: "thread-1" } },
      "agent",
    );
    expect(h.services.links.get(thread.id).kind).toBe("t3_thread");

    const sessionOnly = await call("merge_task_pr", { task: `#${task.number}`, self: [sessionId] });
    expect(sessionOnly.isError).toBe(true);
    expect(sessionOnly.text).toContain("(a T3 thread that isn't one of your ids)");
    const both = await call("merge_task_pr", { task: `#${task.number}`, self: [sessionId, "thread-1"] });
    expect(both.isError).toBe(false);
    expect(merges()).toHaveLength(1);
  });

  it("doesn't count a session left busy on a machine the task has moved from", async () => {
    const task = await reviewTask({ autoMerge: true });
    const stale = h.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: crypto.randomUUID(),
          cwd: "/work/alpha",
          machine: { id: crypto.randomUUID(), name: "engine" },
        },
      },
      "agent",
    );
    // Nothing refreshes it once the task has left that machine, so its last word stands.
    h.services.links.setSnapshot(stale.id, { status: "busy", inApp: false });
    expect((await call("merge_task_pr", { task: `#${task.number}` })).isError).toBe(false);
  });

  it("says plainly when GitHub won't let the board's login change workflow files", async () => {
    const task = await reviewTask({ autoMerge: true });
    gh.failNextMerge(
      "refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission",
    );
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(WORKFLOW_REFUSED);
    expect(h.services.tasks.summary(task.id).status).toBe("review");
  });

  it("finishes the task when the PR turns out merged already, from elsewhere", async () => {
    const task = await reviewTask({ autoMerge: true });
    // A machine's Sail, or the user on GitHub, merged it since the last poll.
    gh.prs.get("o/r#7")!.state = "MERGED";
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(false);
    expect(result.text).toContain(`PR #7 (${PR_URL}) was merged already, from elsewhere; the task is Done.`);
    expect(merges()).toEqual([]);
    const after = h.services.tasks.summary(task.id);
    expect(after.status).toBe("done");
    expect(after.lastNote?.text).toBe("PR #7 was merged already when merge_task_pr came to merge it");
  });

  it("doesn't finish the task when somebody merged the PR elsewhere meanwhile", async () => {
    gh.branches.set(
      "o/r",
      new Map([
        ["main", "m"],
        ["develop", "d"],
        ["release/4", "r"],
      ]),
    );
    const task = await reviewTask({ autoMerge: true, pr: { baseRefName: "develop" } });
    asOwner(() => h.services.tasks.update(task.id, { targetBranch: "develop" }, "user", { byUser: true }));
    // Its base was changed on GitHub since the last poll, then it was merged there.
    Object.assign(gh.prs.get("o/r#7")!, { baseRefName: "release/4", state: "MERGED" });
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("PR #7 was merged already, into release/4, but");
    expect(merges()).toEqual([]);
    expect(h.services.tasks.summary(task.id).status).toBe("review");
  });

  it("uses the method asked for, and refuses one the repository doesn't allow", async () => {
    const task = await reviewTask({ autoMerge: true });
    const refused = await call("merge_task_pr", { task: `#${task.number}`, method: "rebase" });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain("doesn't allow rebase merges");
    expect(merges()).toEqual([]);
    expect(await call("merge_task_pr", { task: `#${task.number}`, method: "merge" })).toMatchObject({ isError: false });
    expect(merges()[0]!.input).toMatchObject({ mergeMethod: "MERGE" });
  });

  it("refuses when the signed-in account can't merge, naming the host", async () => {
    // On a Cortex the account is the server's GitHub App: installed here with the right to read the code only.
    github.uninstall(1);
    github.install({
      id: 2,
      account: "o",
      repositories: ["r"],
      permissions: { contents: "read", pull_requests: "write", metadata: "read" },
    });
    const task = await reviewTask({ autoMerge: true });
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("the signed-in GitHub account can't merge it");
    // A missing approval too: the account is the user's to fix, the approval only the reviewer's.
    const needsApproval = await reviewTask({ autoMerge: true, pr: { reviewDecision: "REVIEW_REQUIRED" } });
    const both = await call("merge_task_pr", { task: `#${needsApproval.number}` });
    expect(both.text).toContain("the signed-in GitHub account can't merge it");
    expect(both.text).not.toContain("approving review");
    expect(merges()).toEqual([]);
  });

  it("refuses unless the task never checks with the user", async () => {
    for (const choice of [{}, checkFlags("before_merge"), checkFlags("mockup_first")]) {
      const task = await reviewTask(choice);
      const result = await call("merge_task_pr", { task: `#${task.number}` });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("this task checks with the user before it merges");
      expect(h.services.tasks.summary(task.id).status).toBe("review");
    }
    expect(merges()).toEqual([]);
  });

  it("refuses failing checks, a conflict, requested changes or a task not in Review", async () => {
    const cases: Array<{ pr: Partial<FakePr>; reason: RegExp }> = [
      { pr: failing, reason: /its checks are failing/ },
      { pr: { mergeable: "CONFLICTING" }, reason: /conflicts with main/ },
      { pr: { reviewDecision: "CHANGES_REQUESTED" }, reason: /requested changes/ },
      { pr: { reviewDecision: "REVIEW_REQUIRED" }, reason: /still needs an approving review/ },
      { pr: { isDraft: true }, reason: /isn't open and ready for review/ },
      { pr: { isCrossRepository: true }, reason: /comes from a fork/ },
    ];
    for (const { pr, reason } of cases) {
      const task = await reviewTask({ autoMerge: true, pr });
      const result = await call("merge_task_pr", { task: `#${task.number}` });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(reason);
    }
    const planned = await reviewTask({ autoMerge: true });
    h.services.tasks.move(planned.id, { status: "in_progress" }, "agent");
    expect((await call("merge_task_pr", { task: `#${planned.number}` })).text).toContain("it isn't in Review");
    expect(merges()).toEqual([]);
  });

  it("names unresolved review conversations when GitHub blocks the PR, apart from a missing approval", async () => {
    const threads = {
      reviewThreads: {
        nodes: [
          { id: "T1", isResolved: false, comments: { nodes: [] } },
          { id: "T2", isResolved: false, comments: { nodes: [] } },
          { id: "T3", isResolved: true, comments: { nodes: [] } },
        ],
      },
    };
    const blocked = (taskId: string, over: Record<string, unknown>) => {
      const link = linkOf(taskId);
      if (link.kind !== "pr" || !link.snapshot) throw new Error("no snapshot");
      h.services.links.setSnapshot(link.id, { ...link.snapshot, mergeState: "blocked", ...over });
    };

    const approved = await reviewTask({ autoMerge: true, pr: threads });
    expect(linkOf(approved.id)).toMatchObject({ snapshot: { unresolvedThreads: 2 } });
    blocked(approved.id, {});
    expect((await call("merge_task_pr", { task: `#${approved.number}` })).text).toContain(
      "GitHub says PR #7 is blocked: it has 2 unresolved review conversations, and the repository may require them resolved",
    );

    const unapproved = await reviewTask({ autoMerge: true, pr: { ...threads, reviewDecision: "REVIEW_REQUIRED" } });
    blocked(unapproved.id, {});
    expect((await call("merge_task_pr", { task: `#${unapproved.number}` })).text).toContain(
      "it still needs an approving review, and 2 unresolved review threads may be holding it back: 2 waiting on a reply",
    );

    // With who spoke last read, the reason names them and tells the threads Sail answered apart.
    const comment = (id: number, login: string, own = false) => ({
      databaseId: id,
      createdAt: "2026-01-01T00:00:00Z",
      authorAssociation: "NONE",
      viewerDidAuthor: own,
      author: { login },
      pullRequestReview: null,
    });
    const named = await reviewTask({
      autoMerge: true,
      pr: {
        reviewDecision: "REVIEW_REQUIRED",
        reviewThreads: {
          nodes: [
            { id: "T1", isResolved: false, comments: { nodes: [comment(1, "coderabbitai")] } },
            { id: "T2", isResolved: false, comments: { nodes: [comment(2, "bob"), comment(3, "me", true)] } },
          ],
        },
      },
    });
    expect((await call("merge_task_pr", { task: `#${named.number}` })).text).toContain(
      "it still needs an approving review, and 2 unresolved review threads (@coderabbitai) may be holding it back: 1 waiting on a reply, 1 answered and waiting on the reviewer",
    );

    // The poll didn't see it blocked, but GitHub's fresh read before the merge does.
    const late = await reviewTask({ autoMerge: true, pr: { ...threads, mergeStateStatus: "BLOCKED" } });
    expect((await call("merge_task_pr", { task: `#${late.number}` })).text).toContain(
      "(BLOCKED): it has 2 unresolved review conversations",
    );
    expect(merges()).toEqual([]);
  });

  it("refuses while the local review is going or left blocking or major findings open", async () => {
    const task = await reviewTask({ autoMerge: true });
    const s = h.services;
    // On a Cortex a local review runs on the machine that holds the task.
    holdOnMachine(s, task.id);
    s.tasks.update(task.id, { autoReview: true }, "user");
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    s.tasks.move(task.id, { status: "review" }, "agent");
    expect((await call("merge_task_pr", { task: `#${task.number}` })).text).toContain(
      "its local review is still going",
    );
    const round = s.reviews.list(task.id).at(-1)!;
    s.reviews.submit(task.id, { round: round.round, findings: [{ severity: "major", title: "Wrong" }] }, "reviewer");
    s.tasks.update(task.id, { autoReview: false }, "user");
    expect((await call("merge_task_pr", { task: `#${task.number}` })).text).toContain(
      "left blocking or major findings open",
    );
    expect(merges()).toEqual([]);
  });

  it("refuses a PR that moved past the head it checked, and shows the new head", async () => {
    const task = await reviewTask({ autoMerge: true });
    gh.prs.get("o/r#7")!.headRefOid = "head-2";
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^CONFLICT: .*moved on to head-2/);
    expect(merges()).toEqual([]);
    expect(linkOf(task.id)).toMatchObject({ snapshot: { headOid: "head-2" } });
    expect(h.services.tasks.summary(task.id).status).toBe("review");
  });

  it("never merges past a branch rule, even when the account could (an admin's)", async () => {
    const task = await reviewTask({ autoMerge: true, pr: { mergeStateStatus: "BLOCKED" } });
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("can't be merged yet (BLOCKED)");
    expect(merges()).toEqual([]);
    expect(h.services.tasks.summary(task.id).status).toBe("review");
    // Still being computed (just after a push): wait, rather than a branch rule.
    gh.prs.get("o/r#7")!.mergeStateStatus = "UNKNOWN";
    expect((await call("merge_task_pr", { task: `#${task.number}` })).text).toContain("try again in a minute");
    expect(merges()).toEqual([]);
  });

  it("merges into the task's target branch, and into no other", async () => {
    const task = await reviewTask({ autoMerge: true, pr: { baseRefName: "release" } });
    asOwner(() => h.services.tasks.update(task.id, { targetBranch: "develop" }, "user", { byUser: true }));
    const wrong = await call("merge_task_pr", { task: `#${task.number}` });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("PR #7 goes into release, but its target branch is develop. Change its base to that");
    expect(merges()).toEqual([]);
    asOwner(() => h.services.tasks.update(task.id, { targetBranch: "release" }, "user", { byUser: true }));
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.text).toContain("into release with a squash merge");
    expect(merges()).toHaveLength(1);
    expect(h.services.tasks.summary(task.id).status).toBe("done");
  });

  it("merges nothing into a branch an agent chose after the user's approval", async () => {
    gh.prs.set("o/r#7", fakePr({ baseRefName: "release" }));
    const s = h.services;
    const project = s.projects.create({ title: "Alpha", repository: "github.com/o/r" });
    const steps = [{ title: "It", status: "done" as const }];
    const task = ownersTask(s, {
      projectId: project.id,
      title: "Add the thing",
      plan: { phases: [{ title: "Do", steps }] },
      links: [{ value: PR_URL }],
      targetBranch: "develop",
      autoMerge: true,
    });
    s.tasks.update(task.id, { autoReview: false, targetBranch: "release" }, "agent");
    s.tasks.move(task.id, { status: "review" }, "agent");
    await refresh(task.id);
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("the task waits for the user's approval");
    expect(merges()).toEqual([]);
  });

  it("never merges into a branch other than the default branch without a target", async () => {
    const task = await reviewTask({ autoMerge: true, pr: { baseRefName: "release" } });
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      "The PR targets release, not the default branch (main), and the task has no target branch of its own",
    );
    expect(merges()).toEqual([]);
  });

  it("says the epic is missing for a PR into an epic's branch on a task outside that epic", async () => {
    const task = await reviewTask({ autoMerge: true, pr: { baseRefName: "epic/2-checkout" } });
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      "PR #7 goes into epic/2-checkout, but the task isn't in an epic that delivers through that branch",
    );
    expect(merges()).toEqual([]);
  });

  it("says until when it waits for a first check, as get_task does", async () => {
    const noChecks = { commits: { nodes: [{ commit: { statusCheckRollup: null } }] } };
    const task = await reviewTask({ autoMerge: true, pr: noChecks });
    const link = linkOf(task.id);
    const seen = Date.parse(link.kind === "pr" ? link.snapshot!.headSeenAt! : "");
    const ends = clockTime(new Date(seen + NO_CHECKS_WAIT_MS).toISOString());
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      `no checks have reported on PR #7 yet; if none do, that counts as passing at ${ends}`,
    );
    const line = async () => (await call("get_task", { task: `#${task.number}` })).text;
    expect(await line()).toContain(`PR o/r#7 (open, no checks yet, passes at ${ends}, approved)`);
    // Nothing merges it without the flag, so there is no wait to tell of.
    h.services.tasks.update(task.id, { autoMerge: false }, "user");
    expect(await line()).toContain("PR o/r#7 (open, checks none, approved)");
    expect(merges()).toEqual([]);
  });

  it("refuses a task with no open PR, or more than one", async () => {
    const task = await reviewTask({ autoMerge: true });
    h.services.links.add(task.id, { value: "https://github.com/o/r/pull/8" }, "agent");
    expect((await call("merge_task_pr", { task: `#${task.number}` })).text).toContain("2 open pull requests");
    const bare = h.services.tasks.create({ projectId: task.projectId, title: "No PR", autoMerge: true });
    expect((await call("merge_task_pr", { task: `#${bare.number}` })).text).toContain("no open pull request");
    expect(merges()).toEqual([]);
  });

  it("leaves a task in an integration epic to Sail's merge into the epic's branch", async () => {
    const task = await reviewTask({ autoMerge: true });
    const s = h.services;
    const epic = s.tasks.createEpic({ projectId: task.projectId, title: "Checkout" }, [task.id], "user");
    s.tasks.setDelivery(epic.id, "integration", "epic/2-checkout", "user", { byUser: true });
    const result = await call("merge_task_pr", { task: `#${task.number}` });
    expect(result.text).toContain("Sail merges its pull request there");
    expect(merges()).toEqual([]);
  });

  it("sets when a task checks with the user over MCP, and shows it in the task", async () => {
    const created = await call("add_to_backlog", { title: "Flag me", repository: "github.com/acme/proj" });
    const ref = /#(\d+)/.exec(created.text)![0];
    const set = async (args: Record<string, unknown>) => (await call("update_task", { task: ref, ...args })).text;
    const line = (text: string) => /^Check with the user: .*$/m.exec(text)?.[0];
    expect(line((await call("get_task", { task: ref })).text)).toContain("the user hasn't chosen");
    expect(line(await set({ checkWithUser: "never" }))).toMatch(/: never\. merge_task_pr/);
    expect(line(await set({ checkWithUser: "mockup_first" }))).toMatch(/: mockup first\. The user picks a version/);
    expect(line(await set({ checkWithUser: "before_merge" }))).toBe(
      "Check with the user: before it merges. They look at its PR and merge it",
    );
    // Skills installed before it name autoMerge.
    expect(line(await set({ autoMerge: "on" }))).toContain(": never.");
    expect(line(await set({ autoMerge: "off" }))).toContain(": before it merges. ");
    expect(line(await set({ autoMerge: "default" }))).toContain("the user hasn't chosen");
    expect(line(await set({ checkWithUser: "never", autoMerge: "on" }))).toContain(": never.");
    // A call that says two different things changes nothing.
    expect(await set({ checkWithUser: "mockup_first", autoMerge: "on" })).toContain("say different things");
    expect(await set({ checkWithUser: "never", autoMerge: "off" })).toContain("say different things");
    expect(line((await call("get_task", { task: ref })).text)).toContain(": never.");
  });

  it("takes the choice as a task is made, and refuses it for an epic and a task for a person", async () => {
    const repository = "github.com/acme/proj";
    const made = await call("create_task", {
      title: "Draw it",
      repository,
      phases: [{ title: "Build", steps: [{ title: "Build it" }] }],
      checkWithUser: "mockup_first",
    });
    expect(made.text).toContain("Check with the user: mockup first.");
    expect((await call("add_to_backlog", { title: "Later", repository, checkWithUser: "never" })).isError).toBe(false);
    expect(h.services.tasks.summaries().map((t) => [t.title, checkChoice(t)])).toEqual(
      expect.arrayContaining([
        ["Draw it", "mockup_first"],
        ["Later", "never"],
      ]),
    );
    const person = await call("add_to_backlog", {
      title: "Call",
      repository,
      manual: true,
      checkWithUser: "mockup_first",
    });
    expect(person.text).toContain("make it a code task first");
    const epic = /#\d+/.exec((await call("create_epic", { title: "Shop", repository })).text)![0];
    for (const checkWithUser of ["never", "before_merge", "mockup_first"]) {
      expect((await call("update_task", { task: epic, checkWithUser })).isError).toBe(true);
    }
  });

  it("says how to put a Mockup phase ahead of a build that is already planned", async () => {
    const s = h.services;
    const id = ownersTask(s, {
      projectId: s.projects.create({ title: "Proj", repository: "github.com/acme/proj" }).id,
      title: "Draw it",
      plan: {
        phases: [{ title: "Build", steps: [{ title: "Add the table" }, { title: "Add the page", notes: "Wide" }] }],
      },
    }).id;
    const set = await call("update_task", { task: id, checkWithUser: "mockup_first" });
    expect(set.isError).toBe(false);
    const { text } = await call("get_task", { task: id });
    expect(text).toContain("pass the Mockup phase first, then every phase and step to keep with its id");
    // Doing what it says, with only what get_task shows, gives the order it asks for and loses nothing of the build.
    const idOf = (line: string) => text.split(line)[1]!.match(/^ {2}\(id: (\S+)\)/)![1]!;
    const kept = {
      id: idOf("Phase 1: Build"),
      title: "Build",
      steps: ["Add the table", "Add the page"].map((title, i) => ({ id: idOf(`1.${i + 1} [ ] ${title}`), title })),
    };
    const [build] = s.tasks.detail(id).phases;
    const mockup = { title: "Mockup", steps: [{ title: "Draw three versions" }, { title: PICK_STEP }] };
    const saved = await call("set_plan", { task: id, phases: [mockup, kept] });
    expect(saved.isError).toBe(false);
    expect(saved.text).not.toContain("Missing step for the user's pick:");
    const after = s.tasks.detail(id).phases;
    expect(after.map((phase) => phase.title)).toEqual(["Mockup", "Build"]);
    expect(after[1]!.id).toBe(build!.id);
    expect(after[1]!.steps).toMatchObject([{ id: build!.steps[0]!.id }, { id: build!.steps[1]!.id, notes: "Wide" }]);
  });

  it("says what a request for the pick put in the task's links, or why it is refused", async () => {
    const made = await call("create_task", {
      title: "Draw it",
      repository: "github.com/acme/proj",
      phases: [{ title: "Mockup", steps: [{ title: "Draw" }, { title: PICK_STEP }] }],
      checkWithUser: "mockup_first",
    });
    const task = /#\d+/.exec(made.text)![0];
    await call("move_task", { task, status: "in_progress" });
    const ask = (message: string) => call("request_attention", { task, message });
    const page = "https://example.com/a";

    expect((await ask("I can't sign in")).text).not.toContain("task's links");
    expect((await ask(`Pick a version: ${page}`)).text).toContain("Nothing was added to the task's links");

    await call("update_step", { task, step: "1.1", status: "done" });
    await call("update_step", { task, step: "1.2", status: "blocked" });
    const refused = await ask("Pick a version");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('label: "Mockup"');
    expect((await ask(`Pick a version: ${page}`)).text).toContain(`Mockups in the task's links: Mockup ${page}`);

    await call("update_step", { task, step: "1.2", status: "done" });
    expect((await ask(`Look at ${page}`)).text).not.toContain("task's links");

    // A second pick is asked for like the first, and only then is there something to build.
    expect((await call("get_task", { task })).text).toContain("The pick is made");
    await call("add_steps", { task, phase: "1", steps: [{ title: PICK_STEP }] });
    const again = (await call("get_task", { task })).text;
    expect(again).toContain(MOCKUP_FIRST_WORK);
    expect(again).not.toContain("The pick is made");
    await call("update_step", { task, step: "1.3", status: "done" });
    expect((await call("get_task", { task })).text).toContain("The pick is made");

    const phases = [{ title: "Mockup", steps: [{ title: "Draw" }] }];
    await call("set_plan", { task, phases, allowDeletes: true });
    expect((await ask(`Pick a version: ${page}`)).text).toContain("add that step with add_steps");
  });

  it("asks for the step at which the user picks while a Mockup first task's plan has none", async () => {
    const repository = "github.com/acme/proj";
    const HINT = "Missing step for the user's pick:";
    const plan = (...titles: string[]) => [{ title: "Mockup", steps: titles.map((title) => ({ title })) }];
    const made = await call("create_task", {
      title: "Draw it",
      repository,
      phases: plan("Draw three versions"),
      checkWithUser: "mockup_first",
    });
    expect(made.text).toContain(HINT);
    const task = /#\d+/.exec(made.text)![0];
    expect((await call("get_task", { task })).text).toContain(HINT);
    expect((await call("update_plan", { task, phases: [{ phase: "1", title: "Mock it up" }] })).text).toContain(HINT);
    // Said while planning, not at every step.
    expect((await call("update_step", { task, step: "1.1", status: "in_progress" })).text).not.toContain(HINT);
    await call("move_task", { task, status: "review" });
    expect((await call("get_task", { task })).text).not.toContain(HINT);
    // What it asks of its agent is said to one that starts on it or reads it at work, not to a planner or at every step.
    expect(made.text).not.toContain(MOCKUP_FIRST_WORK);
    expect((await call("move_task", { task, status: "in_progress" })).text).toContain(MOCKUP_FIRST_WORK);
    expect((await call("get_task", { task })).text).toContain(MOCKUP_FIRST_WORK);
    expect((await call("update_step", { task, step: "1.1", status: "done" })).text).not.toContain(MOCKUP_FIRST_WORK);

    const other = await call("set_plan", { task, phases: plan("Draw", "The user picks a layout"), allowDeletes: true });
    expect(other.text).toContain("rename it with update_step");
    const set = await call("set_plan", { task, phases: plan("Draw", PICK_STEP), allowDeletes: true });
    expect(set.text).not.toContain(HINT);
    // Once they have picked, the text says to build it rather than to stop.
    const picked = await call("update_step", { task, step: "1.2", status: "done" });
    expect(picked.text).toContain("The pick is made");
    expect((await call("get_task", { task })).text).not.toContain(MOCKUP_FIRST_WORK);
    expect((await call("update_task", { task, checkWithUser: "never", planContext: "x" })).text).not.toContain(HINT);
  });
});
