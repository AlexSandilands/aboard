import type { PrSnapshot } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import type { GitHost } from "./gitHost.ts";
import type { RefPrLink } from "./prPoller.ts";
import { WARM_INTERVAL_MS } from "./prPolling.ts";
import { createReleaseFinder } from "./releasePrs.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 10, minute)).toISOString();
const pull = (n: number, repo = "acme/app") => `https://github.com/${repo}/pull/${n}`;

/** An epic delivered through `develop`, its only task merged there at minute 5, and its release PR #90 closed. */
function setup(branch = "develop") {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/app" });
  const epic = s.tasks.createEpic({ projectId: project.id, title: "Checkout" }, [], "user");
  asOwner(() =>
    s.tasks.setDelivery(epic.id, "integration", branch, "user", { adopted: branch === "develop", byUser: true }),
  );
  const plan = { phases: [{ title: "Do", steps: [{ title: "it", status: "done" as const }] }] };
  const task = s.tasks.create({ projectId: project.id, title: "Add it", plan, epicId: epic.id });
  s.tasks.move(task.id, { status: "review" }, "user");
  const show = (taskId: string, url: string, over: Partial<PrSnapshot>) => {
    s.links.add(taskId, { value: url }, "user");
    const link = s.tasks.summary(taskId).links.find((l) => l.url === url)!;
    s.links.setSnapshot(link.id, {
      state: "open",
      title: "A PR",
      checks: "passing",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: branch,
      baseRef: "main",
      defaultBranch: "main",
      updatedAt: null,
      ...over,
    });
  };
  show(task.id, pull(7), { headRef: "feat/x", baseRef: branch, state: "merged", mergedAt: at(5) });
  show(epic.id, pull(90), { state: "closed" });
  const github = {
    open: null as { number: number; url: string } | null,
    merges: [] as Array<{ url: string; mergedAt: string }>,
    asked: 0,
  };
  const host = {
    pollBudgetLow: () => false,
    openPrFrom: () => {
      github.asked++;
      return Promise.resolve(github.open);
    },
    mergesOf: () => Promise.resolve(github.merges),
  } as unknown as GitHost;
  const find = createReleaseFinder({ services: () => s });
  let now = 0;
  const poll = async (after = WARM_INTERVAL_MS) => {
    now += after;
    await find(
      s.links.listByKind("pr").map((link) => ({ link: link as RefPrLink, host })),
      now,
    );
  };
  const urls = () => s.tasks.summary(epic.id).links.map((l) => l.url);
  const status = () => s.tasks.summary(epic.id).status;
  return { s, epic, project, show, github, poll, urls, status };
}

describe("the pull request opened in the place of a closed release", () => {
  it("is linked once it is there, and finishes the epic when it merges", async () => {
    const { epic, show, github, poll, urls, status } = setup();
    await poll();
    expect(urls()).toEqual([pull(90)]);
    github.open = { number: 91, url: pull(91) };
    // Asked at the warm interval, not on every poll.
    await poll(1_000);
    expect(github.asked).toBe(1);
    await poll();
    expect(urls()).toEqual([pull(90), pull(91)]);
    show(epic.id, pull(91), {});
    await poll();
    expect(github.asked).toBe(2);
    expect(status()).toBe("review");
    show(epic.id, pull(91), { state: "merged", mergedAt: at(9) });
    expect(status()).toBe("done");
  });

  it("is found also when it merged before it was seen open, but no release from before the epic's last work", async () => {
    const { github, poll, urls } = setup();
    github.merges = [{ url: pull(80), mergedAt: at(1) }];
    await poll();
    expect(urls()).toEqual([pull(90)]);
    github.merges.unshift({ url: pull(92), mergedAt: at(9) }, { url: pull(91), mergedAt: at(7) });
    await poll();
    expect(urls()).toEqual([pull(90), pull(91)]);
  });

  it("is found merged though the next release is open already, linked or not", async () => {
    for (const linkedFirst of [false, true]) {
      const { epic, show, github, poll, urls, status } = setup();
      github.open = { number: 92, url: pull(92) };
      if (linkedFirst) show(epic.id, pull(92), {});
      github.merges = [{ url: pull(91), mergedAt: at(7) }];
      await poll();
      expect(urls()).toContain(pull(91));
      show(epic.id, pull(91), { state: "merged", mergedAt: at(7) });
      expect(status()).toBe("done");
    }
  });

  it("is found after a release that merged before the epic's last work, open or merged", async () => {
    const { epic, show, github, poll, urls, status } = setup();
    show(epic.id, pull(90), { state: "merged", mergedAt: at(1) });
    github.merges = [{ url: pull(90), mergedAt: at(1) }];
    await poll();
    expect(github.asked).toBe(1);
    expect(urls()).toEqual([pull(90)]);
    expect(status()).toBe("review");
    github.merges.unshift({ url: pull(91), mergedAt: at(7) });
    await poll();
    expect(urls()).toEqual([pull(90), pull(91)]);
    show(epic.id, pull(91), { state: "merged", mergedAt: at(7) });
    expect(status()).toBe("done");
    const open = setup();
    open.show(open.epic.id, pull(90), { state: "merged", mergedAt: at(1) });
    open.github.open = { number: 91, url: pull(91) };
    await open.poll();
    expect(open.urls()).toEqual([pull(90), pull(91)]);
  });

  it("is found though another repository's release from a branch of the same name was linked last", async () => {
    for (const state of ["closed", "merged"] as const) {
      const { epic, show, github, poll, urls } = setup();
      show(epic.id, pull(3, "acme/docs"), { state, ...(state === "merged" ? { mergedAt: at(8) } : {}) });
      github.merges = [{ url: pull(91), mergedAt: at(7) }];
      await poll();
      expect(urls()).toContain(pull(91));
    }
  });

  it("isn't taken for there because of a fork's open one from a branch of the same name", async () => {
    const { epic, show, github, poll, urls } = setup();
    show(epic.id, pull(95), { isCrossRepository: true });
    github.open = { number: 91, url: pull(91) };
    await poll();
    expect(urls()).toContain(pull(91));
  });

  it("isn't looked for on a branch the board made, nor for a finished epic or another repository's", async () => {
    const own = setup("epic/1-checkout");
    const done = setup();
    done.show(done.epic.id, pull(91), { state: "merged", mergedAt: at(9) });
    expect(done.status()).toBe("done");
    const moved = setup();
    moved.s.projects.update(moved.project.id, { repository: "github.com/acme/other" });
    for (const { github, poll } of [own, done, moved]) {
      await poll();
      expect(github.asked).toBe(0);
    }
  });
});
