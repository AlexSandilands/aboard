import {
  checkFlags,
  PICK_STEP,
  type BoardEvent,
  type PrSnapshot,
  type T3ThreadStatus,
  type TaskDetail,
  type TaskSummary,
} from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { boardUrlOf } from "../config.ts";
import { createTestHarness } from "../test/harness.ts";

function setup() {
  // Each call to the clock is a second later, so two requests never share a dedupe key.
  let tick = 0;
  const now = () => new Date(Date.parse("2026-10-01T12:00:00Z") + tick++ * 1000);
  const h = createTestHarness({ integrations: { now } });
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const task = s.tasks.create({
    projectId: project.id,
    title: "Ship it",
    plan: { phases: [{ title: "Build", steps: [{ title: "a" }] }] },
  });
  const created = () =>
    h.events.filter(
      (e): e is Extract<BoardEvent, { type: "notification.created" }> => e.type === "notification.created",
    );
  return { ...h, s, project, task, created };
}

describe("request attention", () => {
  it("flags the task, shows it under Needs attention and notifies once", () => {
    const { s, task, created, events } = setup();
    const flagged = s.attention.request(task.id, "  Please review the plan  ", "claude-code");
    expect(flagged.attentionRequest).toMatchObject({ message: "Please review the plan", actor: "claude-code" });
    expect(flagged.attention).toMatchObject([
      { kind: "agent_request", severity: "warning", message: "Please review the plan", key: "request" },
    ]);
    expect(s.tasks.summaries({ attentionOnly: true }).map((t) => t.id)).toEqual([task.id]);
    expect(created()).toHaveLength(1);
    expect(created()[0]?.notification).toMatchObject({
      kind: "agent_request",
      taskId: task.id,
      title: "Attention requested on #1",
      body: "#1 Ship it\nPlease review the plan",
    });
    expect(events.some((e) => e.type === "task.upserted" && e.task.id === task.id)).toBe(true);
    expect(s.tasks.detail(task.id).events.map((e) => e.type)).toContain("attention_requested");
  });

  it("replaces the standing request and notifies again", () => {
    const { s, task, created } = setup();
    s.attention.request(task.id, "First", "claude-code");
    const second = s.attention.request(task.id, "Second", "copilot");
    expect(second.attentionRequest).toMatchObject({ message: "Second", actor: "copilot" });
    expect(second.attention.map((a) => a.message)).toEqual(["Second"]);
    expect(created()).toHaveLength(2);
  });

  it("keeps the flag when the notification kind is switched off", () => {
    const { s, task, created } = setup();
    s.settings.update({ notifications: { switches: { needs_you: false } } });
    expect(s.attention.request(task.id, "Look", "claude-code").attention).toHaveLength(1);
    expect(created()).toHaveLength(0);
  });

  it("refuses an empty message and a finished task", () => {
    const { s, task } = setup();
    expect(() => s.attention.request(task.id, "   ", "claude-code")).toThrow(/what the user should look at/);
    s.tasks.close(task.id, { resolution: "wont_do" }, "user");
    expect(() => s.attention.request(task.id, "Look", "claude-code")).toThrow(/is done/);
  });

  it("is cleared by an agent or dismissed by the user, and clearing nothing is harmless", async () => {
    const { s, task, request } = setup();
    s.attention.request(task.id, "Look", "claude-code");
    expect(s.attention.clear(task.id, "claude-code")).toMatchObject({ cleared: true });
    expect(s.tasks.summary(task.id)).toMatchObject({ attention: [], attentionRequest: null });
    expect(s.attention.clear(task.id, "claude-code").cleared).toBe(false);

    s.attention.request(task.id, "Look again", "claude-code");
    const res = await request(`/api/tasks/${task.id}/attention-request`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as TaskDetail).attention).toEqual([]);
    expect(s.tasks.summary(task.id).attentionRequest).toBeNull();
    expect(s.tasks.detail(task.id).events.filter((e) => e.type === "attention_cleared")).toHaveLength(2);
  });

  it("drops the request when the task is finished, so reopening it doesn't bring it back", () => {
    const { s, task } = setup();
    s.attention.request(task.id, "Look", "claude-code");
    s.tasks.close(task.id, { resolution: "wont_do" }, "user");
    expect(s.tasks.summary(task.id)).toMatchObject({ attention: [], attentionRequest: null });
    s.tasks.move(task.id, { status: "in_progress" }, "user");
    expect(s.tasks.summary(task.id).attention).toEqual([]);

    s.attention.request(task.id, "Look again", "claude-code");
    s.tasks.move(task.id, { status: "done" }, "user");
    s.tasks.move(task.id, { status: "review" }, "user");
    expect(s.tasks.summary(task.id).attentionRequest).toBeNull();
  });

  it("drops an epic's request when its last task finishes and the epic rolls up to Done", () => {
    const { s, task, project } = setup();
    const epic = s.tasks.createEpic({ projectId: project.id, title: "Feature" }, [task.id], "agent");
    s.attention.request(epic.id, "Look at the epic", "claude-code");
    expect(s.tasks.summary(epic.id).attention).toHaveLength(1);
    s.tasks.close(task.id, { resolution: "wont_do" }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", attention: [], attentionRequest: null });
    expect(s.tasks.detail(epic.id).events.map((e) => e.type)).toContain("attention_cleared");
  });
});

describe("dismissing flags", () => {
  const HEAD = "1111111111111111111111111111111111111111";
  const prSnapshot = (headOid = HEAD): PrSnapshot => ({
    state: "open",
    title: "Ship it",
    checks: "failing",
    reviewDecision: null,
    mergeable: "mergeable",
    headRef: "ship",
    headOid,
    updatedAt: "2026-10-01T11:00:00.000Z",
  });
  const threadSnapshot = (status: T3ThreadStatus, lastActivityAt = "2026-10-01T11:00:00.000Z") => ({
    title: "Agent thread",
    status,
    lastActivityAt,
  });

  /** A task with a failed thread, a PR whose checks fail and a blocked step. */
  function flagged() {
    const ctx = setup();
    const { s, task } = ctx;
    const thread = s.links.add(task.id, { value: "t3code://threads/env/th1" }, "user");
    const pr = s.links.add(task.id, { value: "https://github.com/acme/app/pull/7" }, "user");
    s.links.setSnapshot(thread.id, threadSnapshot("working"));
    s.links.setSnapshot(thread.id, threadSnapshot("failed"));
    s.links.setSnapshot(pr.id, { ...prSnapshot(), checks: "passing" });
    s.links.setSnapshot(pr.id, prSnapshot());
    const step = s.tasks.detail(task.id).phases[0]!.steps[0]!;
    s.plans.updateStep(step.id, { status: "blocked" }, "claude-code");
    const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
    const post = (body: object) =>
      ctx.request(`/api/tasks/${task.id}/attention/dismissals`, { method: "POST", json: body });
    const del = (key?: string) =>
      ctx.request(`/api/tasks/${task.id}/attention/dismissals${key ? `?key=${encodeURIComponent(key)}` : ""}`, {
        method: "DELETE",
      });
    return { ...ctx, thread, pr, step, kinds, post, del };
  }

  it("hides one flag, keeps the link, and lists it as dismissed", async () => {
    const { s, task, thread, kinds, post } = flagged();
    expect(kinds()).toEqual(["blocked_step", "session_failed", "pr_checks_failing"]);
    const res = await post({ key: `link:${thread.id}` });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskSummary;
    expect(body.attention.map((a) => a.kind)).toEqual(["blocked_step", "pr_checks_failing"]);
    expect(body.dismissedAttention).toMatchObject([{ kind: "session_failed", dismissedBy: "user" }]);
    expect(body.links.map((l) => l.id)).toContain(thread.id);
    expect(s.tasks.detail(task.id).events.find((e) => e.type === "attention_dismissed")?.payload).toEqual({
      flags: ["Thread failed"],
    });
    // Dismissing it again (a second tab) is harmless; a flag the task never had is refused.
    expect((await post({ key: `link:${thread.id}` })).status).toBe(200);
    expect((await post({ key: "link:nope" })).status).toBe(409);
  });

  it("raises a dismissed flag again when the state behind it changes", async () => {
    const { s, thread, pr, step, task, kinds, post } = flagged();
    await post({});
    expect(kinds()).toEqual([]);
    expect(s.tasks.summaries({ attentionOnly: true })).toEqual([]);

    // The thread ran and failed again; the PR's checks fail on a new commit; a second step is blocked.
    s.links.setSnapshot(thread.id, threadSnapshot("failed", "2026-10-01T12:30:00.000Z"));
    expect(kinds()).toEqual(["session_failed"]);
    s.links.setSnapshot(pr.id, prSnapshot("2222222222222222222222222222222222222222"));
    expect(kinds()).toEqual(["session_failed", "pr_checks_failing"]);
    const [added] = s.plans.addSteps(step.phaseId, [{ title: "b" }], "claude-code");
    s.plans.updateStep(added!.id, { status: "blocked" }, "claude-code");
    expect(kinds()).toEqual(["blocked_step", "session_failed", "pr_checks_failing"]);
    expect(s.tasks.summary(task.id).dismissedAttention).toEqual([]);
  });

  it("flags a step blocked again after it was unblocked, though it was dismissed before", async () => {
    const { s, task, step, thread, kinds, post } = flagged();
    await post({});
    s.plans.updateStep(step.id, { status: "in_progress" }, "claude-code");
    // The link's dismissals stay (their state hasn't changed); the blocked step's is gone with the block.
    expect(s.tasks.summary(task.id).dismissedAttention.map((a) => a.kind)).toEqual([
      "session_failed",
      "pr_checks_failing",
    ]);
    s.plans.updateStep(step.id, { status: "blocked" }, "claude-code");
    expect(kinds()).toEqual(["blocked_step"]);
    // A snapshot that is momentarily empty (a restore, before the next poll) doesn't cost the thread its dismissal.
    s.links.setSnapshot(thread.id, null);
    s.links.setSnapshot(thread.id, threadSnapshot("failed"));
    expect(kinds()).toEqual(["blocked_step"]);
  });

  it("dismisses everything at once: derived flags, the agent's request and Sail's runs", async () => {
    const { s, task, kinds, post, events } = flagged();
    s.attention.request(task.id, "Look", "claude-code");
    const run = s.sail.record({
      automation: "noop",
      candidate: { dedupeKey: "k", summary: "stuck", taskId: task.id },
      dryRun: false,
    });
    s.sail.finish(run!.id, { status: "failed", error: "No runner", needsAttention: true });
    expect(kinds()).toEqual(["agent_request", "sail", "blocked_step", "session_failed", "pr_checks_failing"]);
    events.length = 0;
    const res = await post({});
    const body = (await res.json()) as TaskSummary;
    expect(body.attention).toEqual([]);
    expect(body.attentionRequest).toBeNull();
    // The request and the runs have their own dismissal, which can't be restored.
    expect(body.dismissedAttention.map((a) => a.kind)).toEqual(["blocked_step", "session_failed", "pr_checks_failing"]);
    expect(events.some((e) => e.type === "task.upserted" && e.task.id === task.id)).toBe(true);
    expect(s.notifications.list().items.filter((n) => n.kind === "pr_checks_failing" && !n.readAt)).toEqual([]);
    // Nothing left to dismiss.
    expect((await post({})).status).toBe(200);
  });

  it("restores one dismissed flag, or all of them", async () => {
    const { s, task, thread, kinds, post, del } = flagged();
    await post({});
    expect((await del(`link:${thread.id}`)).status).toBe(200);
    expect(kinds()).toEqual(["session_failed"]);
    const body = (await (await del()).json()) as TaskSummary;
    expect(body.attention.map((a) => a.kind)).toEqual(["blocked_step", "session_failed", "pr_checks_failing"]);
    expect(body.dismissedAttention).toEqual([]);
    expect(s.tasks.detail(task.id).events.filter((e) => e.type === "attention_restored")).toHaveLength(2);
  });

  it("stops flagging a failed session once the task is Done", () => {
    const { s, task, step, kinds } = flagged();
    s.plans.updateStep(step.id, { status: "done" }, "claude-code");
    s.tasks.move(task.id, { status: "review" }, "user");
    expect(kinds()).toContain("session_failed");
    s.tasks.move(task.id, { status: "done" }, "user");
    expect(kinds()).not.toContain("session_failed");
  });
});

describe("asking for the pick on a Mockup first task", () => {
  const mockupTask = (draw: "todo" | "done" = "done") => {
    const base = setup();
    const { id } = base.s.tasks.create({
      projectId: base.project.id,
      title: "Draw it",
      plan: { phases: [{ title: "Mockup", steps: [{ title: "Draw", status: draw }, { title: PICK_STEP }] }] },
    });
    base.s.tasks.update(id, checkFlags("mockup_first"), "user");
    base.s.tasks.move(id, { status: "in_progress" }, "claude-code");
    const links = () =>
      base.s.tasks
        .detail(id)
        .links.map((l) => [l.label, l.url])
        .toSorted((a, b) => a[1]!.localeCompare(b[1]!));
    const ask = (message: string) => base.s.attention.request(id, message, "claude-code");
    return { ...base, id, links, ask };
  };

  it("refuses a request with no mockup, and leaves nothing behind", () => {
    const { s, id, links, ask, created } = mockupTask();
    expect(() => ask("Pick a version")).toThrow(/no mockup is in its links/);
    // Pages that are something else don't count.
    expect(() => ask("Pick: https://github.com/acme/alpha/pull/3 https://github.com/acme/alpha/issues/4")).toThrow(
      /link\(value/,
    );
    expect(links()).toEqual([]);
    expect(s.tasks.summary(id).attentionRequest).toBeNull();
    expect(created()).toHaveLength(0);
  });

  it("links the mockup the message names", () => {
    const { links, ask, created } = mockupTask();
    const asked = ask("Pick a version: https://example.com/shop.");
    expect(asked.attentionRequest?.message).toBe("Pick a version: https://example.com/shop.");
    expect(links()).toEqual([["Mockup", "https://example.com/shop"]]);
    expect(created()).toHaveLength(1);
  });

  it("adds a later round's address, and none twice", () => {
    const { links, ask } = mockupTask();
    ask("Pick: https://example.com");
    ask("Changed it, same page: https://EXAMPLE.com/");
    ask("Look at the page again");
    expect(links()).toEqual([["Mockup", "https://example.com"]]);
    ask("New: https://example.com/two (the first was https://example.com)");
    expect(links()).toEqual([
      ["Mockup", "https://example.com"],
      ["Mockup 2", "https://example.com/two"],
    ]);
  });

  it("holds a request to the rule when the pick is blocked and an earlier step was left open", () => {
    const { s, id, links, ask } = mockupTask("todo");
    const [draw, pick] = s.tasks.detail(id).phases[0]!.steps;
    s.plans.updateStep(draw!.id, { status: "in_progress" }, "claude-code");
    s.plans.updateStep(pick!.id, { status: "blocked" }, "claude-code");
    expect(s.tasks.summary(id).currentStep?.id).toBe(draw!.id);
    expect(() => ask("Pick a version")).toThrow(/no mockup/);
    ask("Pick a version: https://example.com/a");
    expect(links()).toEqual([["Mockup", "https://example.com/a"]]);
  });

  it("holds a second pick to the rule too, once the first is made", () => {
    const { s, id, links, ask } = mockupTask();
    const [phase] = s.tasks.detail(id).phases;
    s.plans.updateStep(phase!.steps[1]!.id, { status: "done" }, "claude-code");
    const [again] = s.plans.addSteps(phase!.id, [{ title: PICK_STEP }], "claude-code");
    s.plans.updateStep(again!.id, { status: "blocked" }, "claude-code");
    expect(() => ask("Pick a version")).toThrow(/no mockup/);
    ask("Pick a version: https://example.com/a");
    expect(links()).toEqual([["Mockup", "https://example.com/a"]]);
  });

  it("leaves out links to a board and to T3 threads, but not a page with a task of its own", () => {
    const { ask, links, config } = mockupTask();
    const uuid = "3f0c2b8e-7a41-4d5e-9c1b-52d8e6f7a901";
    for (const page of [
      `${boardUrlOf(config)}/?task=2`,
      `${boardUrlOf(config)}/b/my-work/?task=E7`,
      `https://other-board.dev/?task=${uuid}`,
      `https://other-board.dev/b/my-work/?task=${uuid}`,
      `http://engine:3773/${uuid}/${uuid}`,
      `http://engine:3773/${uuid}/thread%3Aproject%3A${uuid}`,
    ]) {
      expect(() => ask(`Pick: ${page}`)).toThrow(/no mockup/);
    }
    ask(`Pick: https://preview.example.com/demo?task=605 or https://preview.example.com/?task=605`);
    expect(links()).toHaveLength(2);
  });

  it("leaves out a thread of the T3 Code found here, whatever its environment is called", () => {
    const status = { detected: true, origin: "http://127.0.0.1:3773", environmentId: "env-1", label: null };
    const { ask, integrations } = mockupTask();
    vi.spyOn(integrations, "t3Status").mockReturnValue({ ...status, liveStatus: "ok", error: null });
    expect(() => ask("Pick: http://127.0.0.1:3773/env-1/thread-1")).toThrow(/no mockup/);
  });

  it("takes no file or broken address the agent linked for a mockup", () => {
    const { s, id, ask } = mockupTask();
    for (const value of [
      "file:///tmp/mockup.html",
      "https://",
      "https://preview.test:80800/a",
      "https://192.168.1.300/",
    ]) {
      s.links.add(id, { value, label: "Mockup" }, "claude-code");
      expect(() => ask("Pick a version")).toThrow(/no mockup/);
    }
    s.links.add(id, { value: "https://example.com/a", label: "Mockup" }, "claude-code");
    expect(ask("Pick a version").attentionRequest).not.toBeNull();
  });

  it("puts the last request's pages first, in its order, also ones linked before", () => {
    const { s, id, ask } = mockupTask();
    const page = (name: string) => `https://example.com/${name}`;
    const shown = () =>
      s.tasks
        .detail(id)
        .links.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .map((l) => l.url.slice(page("").length));
    ask(`Pick: ${page("a")}`);
    ask(`Pick: ${page("b")}`);
    expect(shown()).toEqual(["b", "a"]);
    ask(`Changed: ${page("a")}`);
    expect(shown()).toEqual(["a", "b"]);
    ask(`Changed: ${page("b")}, with notes: ${page("notes")}`);
    expect(shown()).toEqual(["b", "notes", "a"]);
    ask(`New: ${page("c")} (before: ${page("a")})`);
    expect(shown()).toEqual(["c", "a", "b", "notes"]);
  });

  it("gives no name twice after one is removed", () => {
    const { s, links, ask, id } = mockupTask();
    ask("Pick: https://example.com/a or https://example.com/b, or https://example.com/c");
    s.links.remove(s.tasks.detail(id).links.find((l) => l.label === "Mockup 2")!.id, "user");
    ask("New: https://example.com/d");
    expect(links()).toEqual([
      ["Mockup", "https://example.com/a"],
      ["Mockup 3", "https://example.com/c"],
      ["Mockup 4", "https://example.com/d"],
    ]);
  });

  it("takes a mockup the agent linked, and names one linked without saying so", () => {
    const { s, id, links, ask } = mockupTask();
    s.links.add(id, { value: "https://example.com/a", label: "Shop page" }, "claude-code");
    expect(() => ask("Pick a version")).toThrow(/no mockup/);
    ask("Pick a version: https://example.com/a");
    expect(links()).toEqual([["Mockup: Shop page", "https://example.com/a"]]);

    const other = mockupTask();
    other.s.links.add(other.id, { value: "https://example.com/a" }, "claude-code");
    other.s.links.add(other.id, { value: "https://example.com/a", label: "Mockup" }, "claude-code");
    other.ask("Pick a version");
    expect(other.links()).toEqual([["Mockup", "https://example.com/a"]]);
  });

  it("leaves other requests alone: at an earlier step, on another task, after the pick and the board's own", () => {
    const early = mockupTask("todo");
    early.ask("I can't sign in: https://example.com/login");
    expect(early.links()).toEqual([]);

    const { s, id, task, links, ask } = mockupTask();
    s.attention.request(task.id, "Look at https://example.com/a", "claude-code");
    expect(s.tasks.detail(task.id).links).toEqual([]);
    s.attention.request(id, "Stuck for a day", "sail", { fromBoard: true });
    const pick = s.tasks.detail(id).phases[0]!.steps[1]!;
    s.plans.updateStep(pick.id, { status: "done" }, "claude-code");
    ask("Which database?");
    expect(links()).toEqual([]);
  });
});
