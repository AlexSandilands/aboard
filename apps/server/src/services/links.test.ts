import {
  checksWait,
  codeBranch,
  NO_CHECKS_WAIT_MS,
  NO_CI_WAIT_MS,
  SAIL_START_PLANNED,
  type PrSnapshot,
  type TaskStatus,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveAgent } from "../sail/liveAgent.ts";
import { createTestHarness } from "../test/harness.ts";
import { GITHUB_ACTOR } from "./links.ts";

const pr = (state: PrSnapshot["state"]): PrSnapshot => ({
  state,
  title: "Change",
  checks: "passing",
  reviewDecision: null,
  mergeable: "mergeable",
  headRef: "feat/x",
  updatedAt: "2026-10-01T10:00:00Z",
});

function setup(status: TaskStatus = "review", prNumbers: number[] = [1]) {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/app" });
  const task = s.tasks.create({
    projectId: project.id,
    title: "Ship it",
    plan: { phases: [{ title: "Build", steps: [{ title: "a" }] }] },
    links: prNumbers.map((n) => ({ value: `https://github.com/acme/app/pull/${n}` })),
  });
  if (status !== "planned") s.tasks.move(task.id, { status }, "agent");
  const links = s.links.listByKind("pr").filter((l) => l.taskId === task.id);
  const currentStatus = () => s.tasks.summary(task.id).status;
  return { ...h, s, task, links, status: currentStatus };
}

describe("moving Review tasks to Done when their PR merges", () => {
  it("moves a Review task when its only PR merges, logged as github with the PR", () => {
    const { s, task, links, status, events } = setup();
    s.links.setSnapshot(links[0]!.id, pr("open"));
    expect(status()).toBe("review");
    events.length = 0;

    s.links.setSnapshot(links[0]!.id, pr("merged"));

    expect(status()).toBe("done");
    expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({
      type: "status_changed",
      actor: GITHUB_ACTOR,
      payload: { from: "review", to: "done", mergedPr: "acme/app#1" },
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "task.upserted", task: expect.objectContaining({ status: "done" }) }),
    );
  });

  it("waits for every PR, one never fetched counting as open, to be merged or closed", () => {
    const { s, links, status } = setup("review", [1, 2, 3]);
    s.links.setSnapshot(links[1]!.id, pr("open"));
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    expect(status()).toBe("review");
    s.links.setSnapshot(links[1]!.id, pr("closed"));
    // The third PR was never fetched: still open.
    expect(status()).toBe("review");
    // The last one finishing finishes the task.
    s.links.setSnapshot(links[2]!.id, pr("merged"));
    expect(status()).toBe("done");
  });

  it("isn't finished again by what merged before it was reopened, only by a newer merge", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-10-01T12:00:00.500Z") });
    try {
      const { s, task, links, status } = setup("review", [1]);
      const merged = (mergedAt?: string): PrSnapshot => ({ ...pr("merged"), ...(mergedAt ? { mergedAt } : {}) });
      const through = (...statuses: TaskStatus[]) => {
        for (const to of statuses) s.tasks.move(task.id, { status: to }, "agent");
      };
      s.links.setSnapshot(links[0]!.id, merged("2026-10-01T11:00:00Z"));
      expect(status()).toBe("done");
      vi.setSystemTime(Date.parse("2026-10-02T12:00:00.500Z"));
      through("planned", "in_progress", "review");
      expect(status()).toBe("review");
      const link = (n: number) => s.links.add(task.id, { value: `https://github.com/acme/app/pull/${n}` }, "agent").id;
      // One linked late that had merged before, and one closed, bring nothing new either.
      s.links.setSnapshot(link(2), merged("2026-10-01T11:30:00Z"));
      s.links.setSnapshot(link(3), pr("closed"));
      through("in_progress", "review");
      expect(status()).toBe("review");
      expect(s.tasks.detail(task.id).events.filter((e) => e.type === "note")).toEqual([]);

      const fix = link(4);
      s.links.setSnapshot(fix, pr("open"));
      s.links.setSnapshot(fix, merged("2026-10-02T12:30:00Z"));
      expect(status()).toBe("done");
      expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({ payload: { mergedPr: "acme/app#4" } });

      // GitHub needn't say when: one seen merging now is new.
      through("in_progress", "review");
      s.links.setSnapshot(link(5), merged());
      expect(status()).toBe("done");
      // And once it was seen while the task was in progress, a merge after the reopening finishes it in Review.
      vi.setSystemTime(Date.parse("2026-10-03T12:00:00.500Z"));
      through("in_progress");
      s.links.setSnapshot(link(6), merged("2026-10-03T12:30:00Z"));
      through("review");
      expect(status()).toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("with a target branch", () => {
    const into = (baseRef: string | undefined): PrSnapshot => ({ ...pr("merged"), baseRef, defaultBranch: "main" });
    const targeted = (prNumbers = [1]) => {
      const t = setup("planned", prNumbers);
      t.s.tasks.update(t.task.id, { targetBranch: "develop" }, "user");
      t.s.tasks.move(t.task.id, { status: "review" }, "agent");
      const notes = () => t.s.tasks.detail(t.task.id).events.filter((e) => e.type === "note");
      return { ...t, notes };
    };

    it("stays in Review when it merged into another branch, and says so once", () => {
      const { s, task, links, status, notes } = targeted();
      s.links.setSnapshot(links[0]!.id, into("release/4"));
      expect(status()).toBe("review");
      expect(notes()).toMatchObject([
        {
          actor: GITHUB_ACTOR,
          payload: { text: expect.stringMatching(/PR #1 merged into release\/4, not into develop/) },
        },
      ]);
      s.tasks.addNote(task.id, "Handover", "agent");
      s.tasks.move(task.id, { status: "in_progress" }, "agent");
      s.tasks.move(task.id, { status: "review" }, "agent");
      expect(status()).toBe("review");
      expect(notes().filter((n) => n.actor === GITHUB_ACTOR)).toHaveLength(1);
    });

    it("isn't finished by a pull request of another repository", () => {
      const { s, task, links, status, notes } = targeted();
      s.links.setSnapshot(links[0]!.id, into("staging"));
      expect(notes()).toHaveLength(1);
      const other = (n: number, baseRef: string) => {
        const link = s.links.add(task.id, { value: `https://github.com/acme/docs/pull/${n}` }, "agent");
        s.links.setSnapshot(link.id, into(baseRef));
        return s.links.get(link.id);
      };
      for (const link of [other(3, "main"), other(4, "develop")]) {
        expect(status()).toBe("review");
        expect(link.kind === "pr" && link.snapshot?.tookWork).toBeUndefined();
      }
      const text = notes()[0]!.payload.text;
      expect(text).toContain("merged into staging, not into develop");
      expect(notes()).toHaveLength(1);
      expect(codeBranch(s.tasks.summary(task.id), null, "github.com/acme/app")).toBeNull();
    });
  });
});

describe("agent session links", () => {
  const ID = "709f26ed-ce2f-4449-b7eb-3bb01f89f268";
  const session = (
    over: Partial<{
      harness: "claude-code" | "copilot-cli";
      sessionId: string;
      cwd: string;
      machine: { id: string; name: string };
    }> = {},
  ) => ({
    agentSession: { harness: "claude-code" as const, sessionId: ID, cwd: "/work/alpha", ...over },
  });

  it("goes to the machine it was linked again from, whose runner may be a new install, and keeps it when none is named", () => {
    const { s, task } = setup("in_progress", []);
    const on = (id: string) => ({ machine: { id, name: "engine" } });
    const first = s.links.add(task.id, { ...session(on("old")), label: "Implementing #7" }, "claude-code");
    s.links.add(task.id, session(on("new")), "claude-code");
    expect(s.links.get(first.id)).toMatchObject({
      ref: { cwd: "/work/alpha", ...on("new") },
      label: "Implementing #7",
    });
    expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({
      type: "link_updated",
      payload: { linkId: first.id, machine: "engine" },
    });
    const events = s.tasks.detail(task.id).events.length;
    // Linked where nobody can say which machine it is on, from another folder.
    s.links.add(task.id, session({ cwd: "/work" }), "claude-code");
    expect(s.links.get(first.id)).toMatchObject({ ref: { cwd: "/work", ...on("new") } });
    s.links.add(task.id, session({ cwd: "/work", ...on("new") }), "claude-code");
    expect(s.tasks.detail(task.id).events).toHaveLength(events + 1);
  });

  it("links an Antigravity session its machine passes on, and none over REST, which names no machine", async () => {
    const { s, task, request } = setup("in_progress", []);
    const agentSession = { harness: "antigravity" as const, sessionId: ID, cwd: "/work" };
    const res = await request(`/api/tasks/${task.id}/links`, { method: "POST", json: { agentSession } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NEEDS_RUNNER");
    s.links.add(task.id, { agentSession }, "antigravity");
    expect(s.tasks.summary(task.id).links).toMatchObject([
      { kind: "agent_session", url: `agent-session://antigravity/${ID}` },
    ]);
  });

  it("rejects a session id that isn't a UUID or a relative folder over REST", async () => {
    const { s, task, request } = setup("in_progress", []);
    for (const agentSession of [
      { harness: "claude-code", sessionId: `${ID}; calc`, cwd: "/work" },
      { harness: "claude-code", sessionId: ID, cwd: "work" },
    ]) {
      const res = await request(`/api/tasks/${task.id}/links`, { method: "POST", json: { agentSession } });
      expect(res.status).toBe(400);
    }
    expect(s.tasks.summary(task.id).links).toHaveLength(0);
  });
});

describe("when a PR's head was first seen", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const at = (time: string) => vi.setSystemTime(new Date(`2026-12-14T${time}:00.000Z`));
  const head = (headOid: string, over: Partial<PrSnapshot> = {}) => ({ ...pr("open"), headOid, ...over });

  it("is when a slow read of it came back, not when it was asked, so the waits for checks keep their length", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("10:00");
    const { s, links } = setup();
    const { id } = links[0]!;
    /** A read asked at `asked` that takes until `back`. */
    const read = (asked: string, back: string, snapshot: PrSnapshot) => {
      at(asked);
      const readAt = s.links.readStamp();
      at(back);
      s.links.setSnapshot(id, snapshot, { readAt });
      const link = s.links.get(id);
      if (link.kind !== "pr") throw new Error("not a PR");
      return link;
    };
    const none = { checks: "none" } as const;
    for (const [oid, asked, back] of [
      ["a", "11:00", "11:01"], // The first read.
      ["b", "11:20", "11:21"], // A push, which may have come while it was asked.
    ] as const) {
      const seen = Date.parse(`2026-12-14T${back}:00.000Z`);
      const link = read(asked, back, head(oid, none));
      expect(link.snapshot?.headSeenAt).toBe(new Date(seen).toISOString());
      // The order of reads still goes by when they were asked.
      expect(link.syncedAt).toBe(`2026-12-14T${asked}:00.000Z`);
      expect(checksWait(link, seen)).toBe(seen + NO_CHECKS_WAIT_MS);
      const noCi = { ...link, snapshot: { ...link.snapshot!, noCi: true as const } };
      expect(checksWait(noCi, seen)).toBe(seen + NO_CI_WAIT_MS);
    }
    expect(s.links.prChanges([id]).get(id)?.newHead).toBe("2026-12-14T11:21:00.000Z");
  });
});

describe("a thread's read asked before its run ended, as the board's clock steps back", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never counts as after the end, nor replaces a later one, and one asked after the end still counts", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-03T10:00:00.000Z"));
    const { s, task } = setup("in_progress", []);
    const link = s.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th" } }, "sail");
    const run = s.sail.start(
      s.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: { dedupeKey: `start:${task.id}`, summary: "Start", taskId: task.id },
        dryRun: false,
      })!.id,
    );
    s.sail.update(run.id, { threadUrl: link.url });
    vi.setSystemTime(new Date("2026-11-03T10:02:00.000Z"));
    // A read is asked; then the clock is set back a minute, and the run ends before the answer comes.
    const asked = s.links.readStamp();
    vi.setSystemTime(new Date("2026-11-03T10:01:10.000Z"));
    s.sail.finish(run.id, { status: "succeeded", summary: "Started" });
    s.links.setSnapshot(link.id, { title: "T", status: "idle" }, { readAt: asked });
    // From before the end: the thread may still be at work.
    expect(liveAgent(s, task.id)).toContain("may still be at work");
    // A read asked after the end isn't dropped as older news, though the clock is behind the one it was asked by.
    vi.setSystemTime(new Date("2026-11-03T10:01:20.000Z"));
    s.links.setSnapshot(link.id, { title: "T", status: "working" }, { readAt: s.links.readStamp() });
    expect(s.tasks.summary(task.id).links.find((l) => l.id === link.id)).toMatchObject({
      snapshot: { status: "working" },
    });
    // One asked before them all, whose answer comes last, is older news.
    s.links.setSnapshot(link.id, { title: "T", status: "idle" }, { readAt: "2026-11-03T10:01:59.000Z" });
    expect(s.tasks.summary(task.id).links.find((l) => l.id === link.id)).toMatchObject({
      snapshot: { status: "working" },
    });
    // Until the clock is back past the end, a read ties with it, which counts as before: idle isn't taken at its word.
    vi.setSystemTime(new Date("2026-11-03T10:01:30.000Z"));
    s.links.setSnapshot(link.id, { title: "T", status: "idle" }, { readAt: s.links.readStamp() });
    expect(liveAgent(s, task.id)).toContain("may still be at work");
    vi.setSystemTime(new Date("2026-11-03T10:02:05.000Z"));
    s.links.setSnapshot(link.id, { title: "T", status: "idle" }, { readAt: s.links.readStamp() });
    expect(liveAgent(s, task.id)).toBeNull();
  });
});
