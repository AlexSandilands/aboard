import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, type BoardEvent } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../bus.ts";
import { openDatabase } from "../db/database.ts";
import { createServices } from "../services/index.ts";
import type { Services } from "../services/types.ts";
import { createFakeGithub, fakePr } from "../test/fakeGithub.ts";
import type { RunGh } from "./git/gh.ts";
import { createIntegrations } from "./index.ts";
import type { FetchFn } from "./t3/t3.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function setup(opts: { runGh?: RunGh; fetch?: FetchFn; githubFetch?: FetchFn; withDb?: boolean } = {}) {
  const t3Home = mkdtempSync(join(tmpdir(), `${BRAND.id}-int-`));
  homes.push(t3Home);
  mkdirSync(join(t3Home, "userdata"));
  writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ origin: "http://127.0.0.1:3773" }));
  if (opts.withDb) {
    const t3db = new DatabaseSync(join(t3Home, "userdata", "statev2.sqlite"));
    t3db.exec(`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL,
      project_icon_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)`);
    t3db.exec(`INSERT INTO projection_projects VALUES
      ('t3-a', 'Alpha', 'C:\\Work\\Alpha', '{"kind":"monogram","text":"AL","color":"teal"}', '2026-01-01', '2026-01-01', NULL),
      ('t3-b', 'Beta', 'C:\\Work\\Beta', NULL, '2026-01-02', '2026-01-02', NULL)`);
    t3db.close();
  }
  const bus = new EventBus();
  const events: BoardEvent[] = [];
  bus.subscribe((e) => events.push(e));
  let services: Services | null = null;
  // A machine's runner, as the services below are: it reaches GitHub through gh and T3 Code on its own computer. Cortex
  // reaches GitHub through its app instead (githubApp.cloud.test.ts).
  const integrations = createIntegrations(
    {
      config: {
        role: "runner",
        dbPath: ":memory:",
        t3Home,
        pollers: false,
        reposDir: "/nonexistent/repos",
        userHome: "/nonexistent",
        sessionDirs: {
          claudeDir: "/nonexistent/.claude",
          copilotDir: "/nonexistent/.copilot",
          antigravityDir: "/nonexistent/.gemini/antigravity-cli",
          antigravityAppDir: "/nonexistent/.gemini/antigravity",
          codexHome: "/nonexistent/.codex",
        },
        worktreesDir: "/nonexistent/worktrees",
        attachmentsDir: "/nonexistent/attachments",
        instanceId: "00000000-0000-4000-8000-000000000000",
        modelPricesPath: null,
        port: 4317,
        webPort: 5317,
      },
      bus,
      services: () => services!,
    },
    {
      log: { warn: () => {} },
      modelPricesFetch: () => Promise.reject(new Error("no network in tests")),
      ...(opts.runGh ? { runGh: opts.runGh } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.githubFetch ? { githubFetch: opts.githubFetch } : {}),
    },
  );
  services = createServices({
    db: openDatabase(":memory:"),
    role: "runner",
    bus,
    t3Status: () => integrations.t3Status(),
    prHostHoldsTasks: (host) => integrations.prHostHoldsTasks(host),
    attachmentsDir: mkdtempSync(join(tmpdir(), "attachments-")),
    userHome: "/nonexistent",
  });
  return { services, integrations, events };
}

describe("createIntegrations with real services", () => {
  it("mergePr merges a Review task's PR and the task moves to Done", async () => {
    const gh = createFakeGithub();
    gh.prs.set("o/r#5", fakePr());
    const { services, integrations } = setup({ runGh: gh.runGh, githubFetch: gh.fetch });
    const project = services.projects.create({ title: "P", workspaceRoot: "C:/p" });
    const task = services.tasks.create({ projectId: project.id, title: "T" });
    services.plans.setPlan(task.id, { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] }, "agent");
    const link = services.links.add(task.id, { value: "https://github.com/o/r/pull/5" }, "agent");
    await integrations.refreshLink(link.id);
    services.tasks.move(task.id, { status: "review" }, "agent");
    await integrations.mergePr(link.id, { action: "merge", method: "squash" });
    expect(gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
    expect(services.links.get(link.id)).toMatchObject({ snapshot: { state: "merged" } });
    expect(services.tasks.summary(task.id).status).toBe("done");
  });

  it("mergePr refuses while another merge of the task is going, and frees the task once it's done", async () => {
    const gh = createFakeGithub();
    gh.prs.set("o/r#5", fakePr());
    const { services, integrations } = setup({ runGh: gh.runGh, githubFetch: gh.fetch });
    const project = services.projects.create({ title: "P", workspaceRoot: "C:/p" });
    const task = services.tasks.create({ projectId: project.id, title: "T" });
    services.plans.setPlan(task.id, { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] }, "agent");
    const link = services.links.add(task.id, { value: "https://github.com/o/r/pull/5" }, "agent");
    await integrations.refreshLink(link.id);
    services.tasks.move(task.id, { status: "review" }, "agent");

    const release = services.mergeClaims.claim(task.id, "Sail", "#1");
    await expect(integrations.mergePr(link.id, { action: "merge", method: "squash" })).rejects.toThrow(
      "already being merged by Sail",
    );
    expect(gh.mutations).toEqual([]);
    release();

    await integrations.mergePr(link.id, { action: "merge", method: "squash" });
    expect(gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
    expect(services.mergeClaims.holder(task.id)).toBeNull();
  });

  it("mergePr finishes the task when the PR was merged from elsewhere meanwhile, instead of failing", async () => {
    const gh = createFakeGithub();
    gh.prs.set("o/r#5", fakePr());
    const { services, integrations } = setup({ runGh: gh.runGh, githubFetch: gh.fetch });
    const project = services.projects.create({ title: "P", workspaceRoot: "C:/p" });
    const task = services.tasks.create({ projectId: project.id, title: "T" });
    services.plans.setPlan(task.id, { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] }, "agent");
    const link = services.links.add(task.id, { value: "https://github.com/o/r/pull/5" }, "agent");
    await integrations.refreshLink(link.id);
    services.tasks.move(task.id, { status: "review" }, "agent");
    gh.prs.get("o/r#5")!.state = "MERGED";
    await integrations.mergePr(link.id, { action: "merge", method: "squash" });
    expect(services.tasks.summary(task.id).status).toBe("done");
  });

  describe("two merges of one task", () => {
    async function inReview(wrap: (gh: ReturnType<typeof createFakeGithub>) => FetchFn = (gh) => gh.fetch) {
      const gh = createFakeGithub();
      gh.prs.set("o/r#5", fakePr());
      const { services, integrations } = setup({ runGh: gh.runGh, githubFetch: wrap(gh) });
      const project = services.projects.create({ title: "P", workspaceRoot: "C:/p", repository: "github.com/o/r" });
      const task = services.tasks.create({ projectId: project.id, title: "T", autoMerge: true });
      services.tasks.update(task.id, { autoReview: false }, "user");
      services.plans.setPlan(task.id, { phases: [{ title: "Do", steps: [{ title: "It", status: "done" }] }] }, "agent");
      const link = services.links.add(task.id, { value: "https://github.com/o/r/pull/5" }, "agent");
      await integrations.refreshLink(link.id);
      services.tasks.move(task.id, { status: "review" }, "agent");
      return { gh, services, integrations, task, link };
    }

    it("lets the Merge button and an agent's merge_task_pr not both merge: the second is told who has it", async () => {
      let letGo = () => {};
      const held = new Promise<void>((resolve) => (letGo = resolve));
      // GitHub takes its time over the button's merge.
      const t = await inReview((gh) => async (url, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes("mutation MergePullRequest")) await held;
        return gh.fetch(url, init);
      });
      const { gh } = t;
      const button = t.integrations.mergePr(t.link.id, { action: "merge", method: "squash" });
      await vi.waitFor(() => expect(t.services.mergeClaims.holder(t.task.id)).toBe("the Merge button"));
      await expect(t.integrations.mergeTaskPr(t.task.id, {}, "agent")).rejects.toThrow(
        "already being merged by the Merge button",
      );
      letGo();
      await button;
      expect(gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
      expect(t.services.tasks.summary(t.task.id).status).toBe("done");
      expect(t.services.mergeClaims.holder(t.task.id)).toBeNull();
    });

    it("merges nothing when a push lands just before the button's merge, and shows the new head", async () => {
      const t = await inReview();
      t.gh.prs.get("o/r#5")!.headRefOid = "head-2";
      await expect(t.integrations.mergePr(t.link.id, { action: "merge", method: "squash" })).rejects.toThrow(
        "The PR has new commits since it was last checked",
      );
      expect(t.services.links.get(t.link.id)).toMatchObject({ snapshot: { state: "open", headOid: "head-2" } });
      expect(t.services.tasks.summary(t.task.id).status).toBe("review");
      expect(t.services.mergeClaims.holder(t.task.id)).toBeNull();
    });

    it("after a restart halfway through a merge, finds it merged and finishes the task", async () => {
      // The merge reached GitHub, then the server went down before it read the PR again: a new server has no claim.
      const t = await inReview();
      t.gh.prs.get("o/r#5")!.state = "MERGED";
      expect(t.services.mergeClaims.holder(t.task.id)).toBeNull();
      const merged = await t.integrations.mergeTaskPr(t.task.id, {}, "Sail");
      expect(merged).toMatchObject({ alreadyMerged: true });
      expect(t.gh.mutations).toEqual([]);
      expect(t.services.tasks.summary(t.task.id).status).toBe("done");
    });
  });
});
