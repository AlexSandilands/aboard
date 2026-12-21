import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFakeGithub, fakePr } from "../../test/fakeGithub.ts";
import { createFakeGithubApp } from "../../test/fakeGithubApp.ts";
import { createTestHarness } from "../../test/harness.ts";
import { signInBrowser } from "../../test/signIn.ts";
import { createGitHosts, gitHostIssues } from "./gitHosts.ts";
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
  const task = h.services.tasks.create({ title: "Task", projectId: project.id });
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
    h.services.plans.setPlan(task.id, { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] }, "test");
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
    h.services.plans.setPlan(task.id, { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] }, "test");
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
      c.h.services.plans.setPlan(
        c.task.id,
        { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] },
        "test",
      );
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
    c.h.services.plans.setPlan(
      c.task.id,
      { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] },
      "test",
    );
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
    c.h.services.plans.setPlan(
      c.task.id,
      { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] },
      "test",
    );
    const added = c.link();
    await c.h.integrations.refreshLink(added.id);
    c.h.services.tasks.update(c.task.id, { autoMerge: true, autoReview: false }, "user");
    c.h.services.tasks.move(c.task.id, { status: "review" }, "test");
    switchOff = () => void c.h.services.tasks.update(c.task.id, { autoMerge: false }, "user");
    await expect(c.h.integrations.mergeTaskPr(c.task.id, {}, "agent")).rejects.toThrow(/auto-merge/i);
    expect(c.gh.mutations.map((m) => m.operation)).not.toContain("MergePullRequest");
    expect(c.h.services.tasks.summary(c.task.id).status).toBe("review");
  });

  it("merges no PR that replaced the checked one while the app's rights were read", async () => {
    const c = cloud();
    c.gh.prs.set("kay/board#7", fakePr());
    c.gh.prs.set("kay/board#8", fakePr({ number: 8, headRefOid: "f".repeat(40) }));
    await c.connect();
    c.github.install({ id: 1, account: "kay", repositories: ["board"] });
    c.h.services.plans.setPlan(
      c.task.id,
      { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] },
      "test",
    );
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
    c.h.services.plans.setPlan(
      c.task.id,
      { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] },
      "test",
    );
    const added = c.link();
    await c.h.integrations.refreshLink(added.id);
    c.h.services.tasks.update(c.task.id, { autoMerge: true, autoReview: false }, "user");
    c.h.services.tasks.move(c.task.id, { status: "review" }, "test");
    c.gh.unauthorizedNext("MergePullRequest", () => c.h.services.tasks.update(c.task.id, { autoMerge: false }, "user"));
    await expect(c.h.integrations.mergeTaskPr(c.task.id, {}, "agent")).rejects.toThrow(/auto-merge/i);
    expect(c.gh.requests.filter((r) => r.operation === "MergePullRequest")).toHaveLength(1);
    expect(c.gh.mutations.map((m) => m.operation)).not.toContain("MergePullRequest");
    expect(c.h.services.tasks.summary(c.task.id).status).toBe("review");
  });

  it("counts the app's and its owner's comments as the board's own, and nobody else's", async () => {
    const { gh, github, connect, h } = cloud();
    const review = (login: string, viewer: boolean, id: number) => ({
      databaseId: id,
      state: "COMMENTED",
      submittedAt: "2026-12-15T10:00:00Z",
      authorAssociation: "OWNER",
      viewerDidAuthor: viewer,
      author: { login },
      body: "Looks fine",
      commit: { oid: "head-1" },
    });
    gh.prs.set(
      "kay/board#7",
      fakePr({
        reviews: {
          nodes: [review(`${github.app.slug}[bot]`, true, 1), review("kay", false, 2), review("someone", false, 3)],
        },
      }),
    );
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    const app = h.integrations.githubApp!;
    const login = githubAppLogin(app);
    const host = createGithubHost({ login: () => login, fetch: github.fetch });
    const snapshot = await host.readSnapshot({ host: "github.com", repo: "kay/board", number: 7 });
    expect(snapshot.reviews?.map((r) => [r.id, r.own])).toEqual([
      [1, true],
      [2, true],
      [3, false],
    ]);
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

  it("names the project to give a repository none has, and where", async () => {
    const { h, connect } = cloud();
    await connect();
    const { projects, tasks, links, fleet } = h.services;
    const refusal = async (repo: string, projectId: string) => {
      const task = tasks.create({ title: "Task", projectId });
      const added = links.add(task.id, { value: `https://github.com/${repo}/pull/3` }, "test");
      return h.integrations.refreshLink(added.id).then(
        () => "",
        (error: Error) => error.message,
      );
    };
    // The task's project has none.
    const site = projects.create({ title: "Site" });
    expect(await refusal("kay/site", site.id)).toContain(
      "Set Site's Repository to github.com/kay/site in Settings, under Projects",
    );
    // The folder that is a checkout of it says more than which task links it.
    const machine = fleet.add({ instanceId: randomUUID(), name: "pc", routes: [{ kind: "socket", deviceId: "pc" }] });
    const notes = projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder: "/srv/notes" } });
    projects.noticeRemote(machine.id, "/srv/notes", "git@github.com:Kay/Notes.git");
    expect(await refusal("Kay/Notes", site.id)).toContain(
      `Set ${notes.title}'s Repository to github.com/kay/notes in Settings, under Projects`,
    );
    // General is no repository's.
    expect(await refusal("kay/loose", projects.general().id)).toContain(
      "Add a project of github.com/kay/loose to use it",
    );
  });
});

describe("a cloud server's writes and imports", () => {
  it("reads an issue to import, and opens and describes an epic's pull request", async () => {
    const issueUrls: string[] = [];
    const { gh, github, connect, h } = cloud({
      issue: (url) => {
        issueUrls.push(url);
        return Response.json({
          number: 12,
          html_url: "https://github.com/kay/board/issues/12",
          title: "Crash on start",
          body: "It crashes",
          state: "open",
          user: { login: "ana" },
          labels: [],
        });
      },
    });
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    const login = githubAppLogin(h.integrations.githubApp!);
    const host = createGithubHost({ login: () => login, fetch: github.fetch });
    const hosts = createGitHosts([host]);
    expect(await gitHostIssues(hosts).getIssue({ host: "github.com", repo: "kay/board", number: 12 })).toMatchObject({
      title: "Crash on start",
    });
    expect(issueUrls).toEqual(["https://api.github.com/repos/kay/board/issues/12"]);

    gh.prs.set("kay/board#1", fakePr());
    const created = await host.ensurePr({
      host: "github.com",
      repo: "kay/board",
      head: "epic/9-cloud",
      title: "Cloud",
      body: "The epic",
    });
    expect(created).toMatchObject({ created: true });
    await host.setPrBody({ host: "github.com", repo: "kay/board", number: created.number }, "Now with tasks");
    expect(gh.mutations.map((m) => m.operation)).toEqual(["CreatePullRequest", "UpdatePullRequestBody"]);
  });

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
  });

  it("uses a branch already on GitHub as it is", async () => {
    const { gh, github, connect, epic, switchIt } = setUp();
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
    expect(await switchIt()).toMatchObject({ delivery: "integration", integrationBranch: branch });
    expect(gh.mutations).toEqual([]);
    expect(gh.branches.get("kay/board")!.get(branch)).toBe("theirs");
  });

  it("says why it can't, and leaves the delivery as it was", async () => {
    const { gh, github, h, connect, epic, switchIt, delivery } = setUp();
    const refused = async (message: string | RegExp) => {
      await expect(switchIt()).rejects.toThrow(message);
      expect(delivery()).toMatchObject({ delivery: epic.delivery, integrationBranch: null });
    };
    await refused("GitHub isn't connected to this server: connect it in Settings, under GitHub");
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    gh.branches.set("kay/board", new Map());
    await refused(/kay\/board is empty/);
    gh.branches.delete("kay/board");
    gh.failNextMutation("Repository rule violations found\n\nCannot create ref due to creations being restricted.");
    await refused(/creations being restricted/);

    const elsewhere = h.services.projects.create({ title: "Notes" });
    const notes = h.services.tasks.create({ title: "Notes epic", projectId: elsewhere.id, kind: "epic" });
    await expect(h.integrations.setEpicDelivery(notes.id, "integration", "user")).rejects.toThrow(
      "Notes has no repository address",
    );
  });

  it("says to install the app on the repository", async () => {
    const { github, connect, switchIt, delivery } = setUp();
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["other"] });
    await expect(switchIt()).rejects.toThrow(
      /Couldn't make the epic's branch epic\/\d+-checkout: .*isn't installed on kay\/board: install it from Settings/,
    );
    expect(delivery().integrationBranch).toBeNull();
  });

  it("says when GitHub can't be reached", async () => {
    let down = false;
    const c = cloud({ down: () => down });
    await c.connect();
    c.github.install({ id: 1, account: "kay", repositories: ["board"] });
    const epic = c.h.services.tasks.create({ title: "Checkout", projectId: c.task.projectId, kind: "epic" });
    // A token made while GitHub answered, then the network goes.
    await c.h.integrations.githubApp!.tokens.get("github.com", "kay/board");
    down = true;
    await expect(c.h.integrations.setEpicDelivery(epic.id, "integration", "user")).rejects.toThrow(
      /Couldn't make the epic's branch .*: Could not reach GitHub at github.com/,
    );
    expect(c.h.services.tasks.summary(epic.id).integrationBranch).toBeNull();
  });
});
