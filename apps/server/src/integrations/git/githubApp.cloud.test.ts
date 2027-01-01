import { describe, expect, it } from "vitest";
import { createFakeGithub, fakePr } from "../../test/fakeGithub.ts";
import { createFakeGithubApp } from "../../test/fakeGithubApp.ts";
import { createTestHarness } from "../../test/harness.ts";
import { signInBrowser } from "../../test/signIn.ts";
import { ownersTask } from "../../test/tasks.ts";
import { createGithubApp, githubAppLogin } from "./githubApp.ts";
import { createGithubHost } from "./githubHost.ts";
import type { FetchFn } from "../t3/t3.ts";

// A cloud server reading and writing GitHub through its app (ADR 0034): the poll, imports and an epic's pull request,
// each with a token for its own repository. A board on a computer goes on with gh (githubHost.test.ts and the rest).

const PR_URL = "https://github.com/kay/board/pull/7";

const never = (): never => {
  throw new Error("not a PR link");
};

/** GitHub with the app made, and its API answered by the fake that holds the PRs. */
function cloud(
  opts: { issue?: (url: string) => Response; down?: () => boolean; graphql?: (body: string) => void } = {},
) {
  const gh = createFakeGithub();
  const api: FetchFn = (url, init) => {
    if (opts.down?.()) return Promise.reject(new TypeError("fetch failed"));
    if (!url.endsWith("/graphql")) return Promise.resolve(opts.issue?.(url) ?? Response.json({}, { status: 404 }));
    opts.graphql?.(typeof init?.body === "string" ? init.body : "");
    return gh.fetch(url, init);
  };
  const github = createFakeGithubApp({ owner: "Kay", api });
  const h = createTestHarness({ role: "cortex", integrations: { githubFetch: github.fetch } });
  const project = h.services.projects.create({ title: "Board", repository: "github.com/kay/board" });
  const plan = { phases: [{ title: "Do", steps: [{ title: "It", status: "done" as const }] }] };
  const task = ownersTask(h.services, { title: "Task", projectId: project.id, plan });
  const connect = async () => {
    const app = h.integrations.githubApp!;
    const start = app.start("http://127.0.0.1:4317");
    await app.finish(github.issueCode(), new URL(start.action).searchParams.get("state")!);
  };
  const link = () => h.services.links.add(task.id, { value: PR_URL }, "test");
  return { gh, github, h, task, connect, link };
}

describe("a cloud server's poll", () => {
  it("reads a pull request with a token for its repository, and judges merging from the app's permissions", async () => {
    const { gh, github, h, connect, link } = cloud();
    gh.prs.set("kay/board#7", fakePr());
    // What GitHub may say of an app's own permission: nothing the board relies on.
    gh.repos.set("kay/board", {
      squashMergeAllowed: true,
      mergeCommitAllowed: true,
      rebaseMergeAllowed: false,
      autoMergeAllowed: true,
      viewerPermission: null,
    });
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    const added = link();
    await h.integrations.refreshLink(added.id);
    const read = h.services.links.get(added.id);
    expect(read.kind === "pr" && read.snapshot).toMatchObject({ state: "open", canMerge: true });
    // The token that read it opens that one repository.
    const used = github.requests.find((r) => r.path === "/graphql")!.auth!.replace(/^bearer /i, "");
    expect(github.tokens.get(used)?.repo).toBe("kay/board");
  });

  it("can't merge where the app may only read, and says so when it isn't installed", async () => {
    const { gh, github, h, connect, link } = cloud();
    gh.prs.set("kay/board#7", fakePr());
    await connect();
    const added = link();
    // The panel's refresh says why; the poll logs it.
    await expect(h.integrations.refreshLink(added.id)).rejects.toThrow("isn't installed on kay/board");

    github.install({
      id: 1,
      account: "kay",
      repositories: ["board"],
      permissions: { contents: "read", pull_requests: "write" },
    });
    // The miss is remembered for half a minute; a new link is read afresh.
    h.integrations.githubApp!.tokens.clear("github.com", "kay/board");
    const app = createGithubApp({
      secrets: h.services.serverSecrets,
      bots: h.services.githubBots,
      repositories: () => ["kay/board"],
      fetch: github.fetch,
    });
    const login = githubAppLogin(app);
    const host = createGithubHost({ login: () => login, fetch: github.fetch });
    expect(await host.readSnapshot({ host: "github.com", repo: "kay/board", number: 7 })).toMatchObject({
      canMerge: false,
    });
  });

  it("merges from the Merge button as the app, whatever account read the PR last", async () => {
    const { gh, github, h, task, connect, link } = cloud();
    gh.prs.set("kay/board#7", fakePr());
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    const added = link();
    await h.integrations.refreshLink(added.id);
    h.services.tasks.move(task.id, { status: "review" }, "test");
    // A machine holding the task read it with an account that can't merge; the app's grant is what counts.
    const read = h.services.links.get(added.id);
    h.services.links.setSnapshot(added.id, { ...(read.kind === "pr" ? read.snapshot! : never()), canMerge: false });
    await h.integrations.mergePr(added.id, { action: "merge", method: "squash" });
    expect(gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
    expect(h.services.tasks.summary(task.id).status).toBe("done");
  });

  it("merges from the Merge button only for the owner at a browser, never for an agent's credential", async () => {
    const { gh, github, h, task, connect, link } = cloud();
    gh.prs.set("kay/board#7", fakePr());
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    const added = link();
    await h.integrations.refreshLink(added.id);
    h.services.tasks.move(task.id, { status: "review" }, "test");
    const merge = { method: "POST", json: { action: "merge", method: "squash" } };
    // Auto-merge is off: an agent's credential is no person's click.
    const { token } = h.services.devices.add({ kind: "client", name: "agent" });
    const agent = await h.request(`/api/links/${added.id}/merge`, {
      ...merge,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(agent.status).toBe(403);
    expect(gh.mutations).toEqual([]);
    const browser = await signInBrowser(h);
    expect((await browser.request(`/api/links/${added.id}/merge`, merge)).status).toBe(200);
    expect(gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
  });

  it("judges merge_task_pr by the app's grant too, not by the account that read the PR last", async () => {
    const ready = async (permissions?: Record<string, string>) => {
      const c = cloud();
      c.gh.prs.set("kay/board#7", fakePr());
      await c.connect();
      c.github.install({ id: 1, account: "kay", repositories: ["board"], ...(permissions ? { permissions } : {}) });
      const added = c.link();
      await c.h.integrations.refreshLink(added.id);
      c.h.services.tasks.update(c.task.id, { autoMerge: true, autoReview: false }, "user");
      c.h.services.tasks.move(c.task.id, { status: "review" }, "test");
      // As a machine holding the task would have read it, with its own account.
      const machineRead = (canMerge: boolean) => {
        const read = c.h.services.links.get(added.id);
        c.h.services.links.setSnapshot(added.id, { ...(read.kind === "pr" ? read.snapshot! : never()), canMerge });
      };
      return { ...c, machineRead };
    };

    const allowed = await ready();
    allowed.machineRead(false);
    await allowed.h.integrations.mergeTaskPr(allowed.task.id, {}, "agent");
    expect(allowed.gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
    expect(allowed.h.services.tasks.summary(allowed.task.id).status).toBe("done");

    const readOnly = await ready({ contents: "read", pull_requests: "write" });
    readOnly.machineRead(true);
    await expect(readOnly.h.integrations.mergeTaskPr(readOnly.task.id, {}, "agent")).rejects.toThrow(
      "the signed-in GitHub account can't merge it",
    );
    expect(readOnly.gh.mutations).toEqual([]);
  });

  it("merges nothing once the owner switched auto-merge off while the app's rights were read", async () => {
    const c = cloud();
    c.gh.prs.set("kay/board#7", fakePr());
    await c.connect();
    c.github.install({ id: 1, account: "kay", repositories: ["board"] });
    const added = c.link();
    await c.h.integrations.refreshLink(added.id);
    c.h.services.tasks.update(c.task.id, { autoMerge: true, autoReview: false }, "user");
    c.h.services.tasks.move(c.task.id, { status: "review" }, "test");
    const merging = c.h.integrations.mergeTaskPr(c.task.id, {}, "agent").catch((error: unknown) => error);
    // While the merge asks GitHub what the app may do.
    c.h.services.tasks.update(c.task.id, { autoMerge: false }, "user");
    expect(await merging).toBeInstanceOf(Error);
    expect(c.gh.mutations.map((m) => m.operation)).not.toContain("MergePullRequest");
    expect(c.h.services.tasks.summary(c.task.id).status).toBe("review");
  });

  it("merges nothing once the owner switched auto-merge off while GitHub was asked for the PR's target", async () => {
    let switchOff = (): void => {};
    const c = cloud({ graphql: (body) => body.includes("PullRequestMergeTarget") && switchOff() });
    c.gh.prs.set("kay/board#7", fakePr());
    await c.connect();
    c.github.install({ id: 1, account: "kay", repositories: ["board"] });
    const added = c.link();
    await c.h.integrations.refreshLink(added.id);
    c.h.services.tasks.update(c.task.id, { autoMerge: true, autoReview: false }, "user");
    c.h.services.tasks.move(c.task.id, { status: "review" }, "test");
    switchOff = () => void c.h.services.tasks.update(c.task.id, { autoMerge: false }, "user");
    await expect(c.h.integrations.mergeTaskPr(c.task.id, {}, "agent")).rejects.toThrow(
      /checks with the user before it merges/,
    );
    expect(c.gh.mutations.map((m) => m.operation)).not.toContain("MergePullRequest");
    expect(c.h.services.tasks.summary(c.task.id).status).toBe("review");
  });

  it("merges no PR that replaced the checked one while the app's rights were read", async () => {
    const c = cloud();
    c.gh.prs.set("kay/board#7", fakePr());
    c.gh.prs.set("kay/board#8", fakePr({ number: 8, headRefOid: "f".repeat(40) }));
    await c.connect();
    c.github.install({ id: 1, account: "kay", repositories: ["board"] });
    const added = c.link();
    await c.h.integrations.refreshLink(added.id);
    c.h.services.tasks.update(c.task.id, { autoMerge: true, autoReview: false }, "user");
    c.h.services.tasks.move(c.task.id, { status: "review" }, "test");
    const seven = c.h.services.links.get(added.id);
    const merging = c.h.integrations.mergeTaskPr(c.task.id, {}, "agent");
    // While the merge asks GitHub what the app may do: #7 is unlinked and #8, at another head, linked ready.
    c.h.services.links.remove(added.id, "user");
    const eight = c.h.services.links.add(c.task.id, { value: "https://github.com/kay/board/pull/8" }, "user");
    if (seven.kind !== "pr" || !seven.snapshot) throw new Error("#7 has no snapshot");
    c.h.services.links.setSnapshot(eight.id, { ...seven.snapshot, headOid: "f".repeat(40), canMerge: false });
    await expect(merging).rejects.toThrow(/changed/i);
    expect(c.gh.mutations.map((m) => m.operation)).not.toContain("MergePullRequest");
  });

  it("merges nothing once the owner switched auto-merge off while GitHub refused the merge's cached token", async () => {
    const c = cloud();
    c.gh.prs.set("kay/board#7", fakePr());
    await c.connect();
    c.github.install({ id: 1, account: "kay", repositories: ["board"] });
    const added = c.link();
    await c.h.integrations.refreshLink(added.id);
    c.h.services.tasks.update(c.task.id, { autoMerge: true, autoReview: false }, "user");
    c.h.services.tasks.move(c.task.id, { status: "review" }, "test");
    c.gh.unauthorizedNext("MergePullRequest", () => c.h.services.tasks.update(c.task.id, { autoMerge: false }, "user"));
    await expect(c.h.integrations.mergeTaskPr(c.task.id, {}, "agent")).rejects.toThrow(
      /checks with the user before it merges/,
    );
    expect(c.gh.requests.filter((r) => r.operation === "MergePullRequest")).toHaveLength(1);
    expect(c.gh.mutations.map((m) => m.operation)).not.toContain("MergePullRequest");
    expect(c.h.services.tasks.summary(c.task.id).status).toBe("review");
  });

  it("reaches no repository but the board's projects'", async () => {
    const { gh, github, h, connect, task } = cloud();
    gh.prs.set("kay/other#3", fakePr());
    await connect();
    github.install({ id: 1, account: "kay", repositories: null });
    const added = h.services.links.add(task.id, { value: "https://github.com/kay/other/pull/3" }, "test");
    await expect(h.integrations.refreshLink(added.id)).rejects.toThrow(
      "kay/other isn't the repository of a project on this board, so the server's GitHub App isn't used for it here. " +
        "Board's is github.com/kay/board: add a project of github.com/kay/other, or change Board's Repository in Settings",
    );
    expect(github.requests.filter((r) => r.path === "/graphql")).toEqual([]);
  });
});

describe("a cloud server's writes and imports", () => {
  it("leaves a machine's runner with gh", () => {
    const h = createTestHarness({ role: "runner" });
    expect(h.integrations.githubApp).toBeNull();
    expect(h.integrations.gitHostStatuses()[0]?.kind).toBe("github");
  });
});

describe("an epic's integration branch on a cloud server", () => {
  const setUp = () => {
    const c = cloud();
    const epic = c.h.services.tasks.create({ title: "Checkout", projectId: c.task.projectId, kind: "epic" });
    const switchIt = () => c.h.integrations.setEpicDelivery(epic.id, "integration", "user");
    const delivery = () => c.h.services.tasks.summary(epic.id);
    return { ...c, epic, switchIt, delivery };
  };

  it("makes the branch on GitHub with the app, from the default branch, and switches", async () => {
    const { gh, github, h, connect, epic, switchIt, delivery } = setUp();
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    const branch = `epic/${epic.number}-checkout`;
    expect(await switchIt()).toMatchObject({ delivery: "integration", integrationBranch: branch });
    expect(gh.mutations).toEqual([
      {
        operation: "CreateRef",
        input: { repositoryId: "R_kay/board", name: `refs/heads/${branch}`, oid: "oid-kay/board-main" },
      },
    ]);
    // Its tasks carry the branch, which a machine starts them from as it does at home (sail/actions.test.ts).
    const child = h.services.tasks.create({ title: "Pay", projectId: epic.projectId, epicId: epic.id });
    expect(h.services.tasks.summary(child.id).integrationBranch).toBe(branch);
    // Back to main and on again: the branch is there, and used as it is.
    gh.branches.get("kay/board")!.set(branch, "moved-on");
    await h.integrations.setEpicDelivery(epic.id, "main", "user");
    expect(delivery()).toMatchObject({ delivery: "main" });
    expect(await switchIt()).toMatchObject({ delivery: "integration", integrationBranch: branch });
    expect(gh.mutations).toHaveLength(1);
    expect(gh.branches.get("kay/board")!.get(branch)).toBe("moved-on");
  });

  it("keeps a switch back to main made while the branch was still being made", async () => {
    const { github, h, connect, epic, switchIt, delivery } = setUp();
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    const making = switchIt();
    await h.integrations.setEpicDelivery(epic.id, "main", "user");
    await making;
    expect(delivery().delivery).toBe("main");
    // The branch was made for it all the same, so it is the epic's own when it switches again.
    expect(await switchIt()).toMatchObject({ delivery: "integration", integrationBranchAdopted: false });
  });

  it("takes a branch already on GitHub for its own only when the epic made it, else once it is named", async () => {
    const { gh, github, h, connect, epic, switchIt, delivery } = setUp();
    const branch = `epic/${epic.number}-checkout`;
    gh.branches.set(
      "kay/board",
      new Map([
        ["main", "m"],
        [branch, "theirs"],
      ]),
    );
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    await expect(switchIt()).rejects.toThrow(/already has a branch epic\/\d+-checkout.*the board didn't make it/);
    expect(delivery()).toMatchObject({ integrationBranch: null });
    // Named, it is used as it is, as any branch that existed already.
    await h.integrations.setEpicDelivery(epic.id, "integration", "user", { branch });
    expect(delivery()).toMatchObject({
      delivery: "integration",
      integrationBranch: branch,
      integrationBranchAdopted: true,
    });
    expect(gh.mutations).toEqual([]);
    expect(gh.branches.get("kay/board")!.get(branch)).toBe("theirs");
  });
});
