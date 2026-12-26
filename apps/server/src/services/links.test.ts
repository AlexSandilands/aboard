import { asOwner } from "../test/signIn.ts";
import {
  agentAtWorkOn,
  checksWait,
  codeBranch,
  NO_CHECKS_WAIT_MS,
  NO_CI_WAIT_MS,
  SAIL_START_PLANNED,
  type PrSnapshot,
  type TaskStatus,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { liveAgent } from "../sail/liveAgent.ts";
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

  it("counts a first snapshot that is already merged as the merge", () => {
    const { s, links, status } = setup();
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    expect(status()).toBe("done");
  });

  it("leaves a task in progress alone", () => {
    const { s, links, status } = setup("in_progress");
    s.links.setSnapshot(links[0]!.id, pr("open"));
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    expect(status()).toBe("in_progress");
  });

  it("does not pull back a task the user moved out of Done after the merge", () => {
    const { s, task, links, status } = setup();
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    s.tasks.move(task.id, { status: "review" }, "user");
    // Later polls report the same merged PR, possibly with fresher fields.
    s.links.setSnapshot(links[0]!.id, { ...pr("merged"), checks: "failing" });
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    expect(status()).toBe("review");
  });

  it("ignores archived tasks", () => {
    const { s, task, links, status } = setup();
    s.tasks.update(task.id, { archived: true }, "user");
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    expect(status()).toBe("review");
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

  describe("with a target branch", () => {
    const into = (baseRef: string | undefined): PrSnapshot => ({ ...pr("merged"), baseRef, defaultBranch: "main" });
    const targeted = (prNumbers = [1]) => {
      const t = setup("planned", prNumbers);
      t.s.tasks.update(t.task.id, { targetBranch: "develop" }, "user");
      t.s.tasks.move(t.task.id, { status: "review" }, "agent");
      const notes = () => t.s.tasks.detail(t.task.id).events.filter((e) => e.type === "note");
      return { ...t, notes };
    };

    it("finishes once merged into its target, or straight into the default branch", () => {
      for (const base of ["develop", "main", undefined]) {
        const { s, links, status, notes } = targeted();
        s.links.setSnapshot(links[0]!.id, into(base));
        expect(status()).toBe("done");
        expect(notes()).toEqual([]);
      }
    });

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

    it("is finished by the one of its PRs that went into its target", () => {
      const { s, links, status } = targeted([1, 2]);
      s.links.setSnapshot(links[0]!.id, into("release/4"));
      expect(status()).toBe("review");
      s.links.setSnapshot(links[1]!.id, into("develop"));
      expect(status()).toBe("done");
    });

    it("follows its epic's branch the same way, made by the board or not", () => {
      for (const [branch, adopted] of [
        ["epic/2-checkout", false],
        ["develop", true],
      ] as const) {
        const { s, task, links, status } = setup("planned");
        const epic = s.tasks.createEpic({ projectId: task.projectId, title: "Checkout" }, [task.id], "user");
        asOwner(() => s.tasks.setDelivery(epic.id, "integration", branch, "user", { adopted, byUser: true }));
        s.tasks.move(task.id, { status: "review" }, "agent");
        s.links.setSnapshot(links[0]!.id, into("release/4"));
        expect(status()).toBe("review");
        const note = s.tasks.detail(task.id).events.filter((e) => e.type === "note" && e.actor === GITHUB_ACTOR);
        expect(note).toMatchObject([{ payload: { text: expect.stringContaining(`not into ${branch}`) } }]);
        // Straight into the default branch is where the epic's work ends up too.
        s.links.setSnapshot(links[0]!.id, into("main"));
        s.tasks.move(task.id, { status: "in_progress" }, "agent");
        s.tasks.move(task.id, { status: "review" }, "agent");
        expect(status()).toBe("done");
      }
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

    it("isn't finished by any once its project has no repository, and says so", () => {
      const { s, task, links, status, notes } = targeted();
      s.links.remove(links[0]!.id, "user");
      s.projects.update(task.projectId, { repository: null });
      const link = s.links.add(task.id, { value: "https://github.com/acme/docs/pull/3" }, "agent");
      s.links.setSnapshot(link.id, into("main"));
      expect(status()).toBe("review");
      const stored = s.links.get(link.id);
      expect(stored.kind === "pr" && stored.snapshot?.tookWork).toBeUndefined();
      expect(notes()[0]!.payload.text).toContain("the task's project has no repository");
    });

    it("says so when only one of another repository merged", () => {
      const { s, task, links, status, notes } = targeted();
      s.links.remove(links[0]!.id, "user");
      const link = s.links.add(task.id, { value: "https://github.com/acme/docs/pull/3" }, "agent");
      s.links.setSnapshot(link.id, into("main"));
      expect(status()).toBe("review");
      expect(notes()[0]!.payload.text).toContain("PR #3 merged into main of acme/docs, not into develop");
    });

    it("remembers a merge that took the work there, whatever the target becomes", () => {
      const { s, task, links } = targeted();
      const taken = () => {
        const link = s.tasks.summary(task.id).links.find((l) => l.kind === "pr")!;
        return link.kind === "pr" ? link.snapshot?.tookWork : null;
      };
      s.links.setSnapshot(links[0]!.id, { ...into("develop"), state: "open" });
      expect(taken()).toBeUndefined();
      s.links.setSnapshot(links[0]!.id, into("develop"));
      expect(taken()).toBe(true);
      asOwner(() => s.tasks.update(task.id, { targetBranch: "release/4" }, "user", { byUser: true }));
      s.links.setSnapshot(links[0]!.id, into("develop"));
      expect(taken()).toBe(true);

      const other = targeted();
      other.s.links.setSnapshot(other.links[0]!.id, into("release/4"));
      const stray = other.s.tasks.summary(other.task.id).links.find((l) => l.kind === "pr")!;
      expect(stray.kind === "pr" && stray.snapshot?.tookWork).toBeUndefined();
    });

    it("follows the project's default target the same way", () => {
      const { s, task, links, status } = setup();
      asOwner(() => s.projects.update(task.projectId, { targetBranch: "develop" }));
      s.links.setSnapshot(links[0]!.id, into("release/4"));
      expect(status()).toBe("review");
    });
  });

  it("does not move a task whose PRs were all closed without merging", () => {
    const { s, links, status } = setup("review", [1, 2]);
    s.links.setSnapshot(links[0]!.id, pr("closed"));
    s.links.setSnapshot(links[1]!.id, pr("closed"));
    expect(status()).toBe("review");
  });

  it("ignores PR links that are never polled", () => {
    const { s, task, links, status } = setup();
    s.links.add(task.id, { value: "https://gitlab.com/acme/app/-/merge_requests/3", kind: "pr" }, "agent");
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    expect(status()).toBe("done");
  });

  it("ignores PRs on hosts gh isn't signed in to, though they parse as GitHub PRs", () => {
    const { s, task, links, status } = setup();
    // The harness's gh status is unknown: only github.com holds a task back.
    s.links.add(task.id, { value: "https://github.example.com/team/svc/pull/3" }, "agent");
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    expect(status()).toBe("done");
  });

  it("keeps counting an Enterprise PR fetched before, though its host isn't polled right now", () => {
    const { s, task, links, status } = setup();
    const ghe = s.links.add(task.id, { value: "https://github.example.com/team/svc/pull/3" }, "agent");
    s.links.setSnapshot(ghe.id, pr("open"));
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    expect(status()).toBe("review");
  });
});

describe("completing tasks that enter Review with their PRs already merged", () => {
  const upserts = (events: ReturnType<typeof setup>["events"], taskId: string) =>
    events.flatMap((e) => (e.type === "task.upserted" && e.task.id === taskId ? [e.task.status] : []));

  it("moves on to Done as github when every PR is finished and one merged", () => {
    const { s, task, links, status, events } = setup("in_progress", [1, 2]);
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    s.links.setSnapshot(links[1]!.id, pr("closed"));
    expect(status()).toBe("in_progress");
    events.length = 0;

    const summary = s.tasks.move(task.id, { status: "review" }, "agent");

    expect(summary.status).toBe("done");
    expect(s.tasks.detail(task.id).events.slice(-2)).toMatchObject([
      { type: "status_changed", actor: "agent", payload: { from: "in_progress", to: "review" } },
      {
        type: "status_changed",
        actor: GITHUB_ACTOR,
        payload: { from: "review", to: "done", mergedPr: `acme/app#${links[0]!.url.split("/").at(-1)}` },
      },
    ]);
    // Both moves share one write, so clients only ever see the final state.
    expect(upserts(events, task.id)).toEqual(["done"]);
  });

  it("does the same for a move through the REST API", async () => {
    const { s, task, links, request, status } = setup("in_progress");
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    const res = await request(`/api/tasks/${task.id}/move`, { method: "POST", json: { status: "review" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "done" });
    expect(status()).toBe("done");
  });

  it("stays in Review without PR links", () => {
    const { s, task, status } = setup("in_progress", []);
    s.tasks.move(task.id, { status: "review" }, "agent");
    expect(status()).toBe("review");
  });

  it("stays in Review when moved back from Done", () => {
    const { s, task, links, status } = setup("in_progress");
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    s.tasks.move(task.id, { status: "done" }, "agent");
    s.tasks.move(task.id, { status: "review" }, "user");
    expect(status()).toBe("review");
  });

  it("ignores archived tasks", () => {
    const { s, task, links, status } = setup("in_progress");
    s.links.setSnapshot(links[0]!.id, pr("merged"));
    s.tasks.update(task.id, { archived: true }, "user");
    s.tasks.move(task.id, { status: "review" }, "user");
    expect(status()).toBe("review");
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

  it("stores the session under a synthetic URL with its ref", () => {
    const { s, task } = setup("in_progress", []);
    const link = s.links.add(task.id, session(), "claude-code");
    expect(link).toMatchObject({
      kind: "agent_session",
      url: `agent-session://claude-code/${ID}`,
      ref: { harness: "claude-code", sessionId: ID, cwd: "/work/alpha" },
      snapshot: null,
    });
    expect(s.tasks.summary(task.id).links.map((l) => l.kind)).toEqual(["agent_session"]);
  });

  it("is one link per harness and session, however the id is cased", () => {
    const { s, task } = setup("in_progress", []);
    const first = s.links.add(task.id, session(), "claude-code");
    const again = s.links.add(task.id, session({ sessionId: ID.toUpperCase() }), "claude-code");
    const copilot = s.links.add(task.id, session({ harness: "copilot-cli" }), "copilot-cli");
    expect(again.id).toBe(first.id);
    expect(copilot.id).not.toBe(first.id);
    expect(s.tasks.summary(task.id).links).toHaveLength(2);
    expect(again).toMatchObject({ ref: { sessionId: ID } });
    expect(s.tasks.detail(task.id).events.some((e) => e.type === "link_updated")).toBe(false);
  });

  it("updates the folder and label when a session is linked again, and keeps the label when none is given", () => {
    const { s, task } = setup("in_progress", []);
    const first = s.links.add(task.id, { ...session({ cwd: "/work" }), label: "Planning #7" }, "claude-code");
    expect(first.label).toBe("Planning #7");
    // Linked again from another folder without a label (the usual re-link): the newest folder, the same label.
    const moved = s.links.add(task.id, session({ cwd: "/work/alpha" }), "claude-code");
    expect(moved.id).toBe(first.id);
    expect(s.links.get(first.id)).toMatchObject({ ref: { cwd: "/work/alpha" }, label: "Planning #7" });
    expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({
      type: "link_updated",
      payload: { from: "/work", to: "/work/alpha" },
    });
    const again = s.links.add(task.id, { ...session(), label: "Implementing #7" }, "claude-code");
    expect(again.id).toBe(first.id);
    expect(s.links.get(first.id).label).toBe("Implementing #7");
    expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({
      type: "link_updated",
      payload: { label: "Implementing #7" },
    });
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

  it("accepts a session the board started itself, in a worktree outside the project's folder", () => {
    // Sail's headless runs link their `claude -p` sessions this way (#85).
    const { s, task } = setup("in_progress", []);
    const cwd = "C:\\Users\\me\\worktrees\\alpha-42";
    const link = s.links.add(task.id, { ...session({ cwd }), label: "Sail run" }, "sail");
    expect(link).toMatchObject({ kind: "agent_session", label: "Sail run", ref: { cwd } });
    expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({ type: "link_added", actor: "sail" });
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

  it("keeps the session's status snapshot and publishes when it changes", () => {
    const { s, task, events } = setup("in_progress", []);
    const link = s.links.add(task.id, session(), "claude-code");
    events.length = 0;
    s.links.setSnapshot(link.id, { status: "busy", inApp: false });
    s.links.setSnapshot(link.id, { status: "busy", inApp: false });
    expect(events.filter((e) => e.type === "task.upserted")).toHaveLength(1);
    expect(s.links.get(link.id)).toMatchObject({ snapshot: { status: "busy", inApp: false } });
  });
});

describe("when a PR's head was first seen", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const at = (time: string) => vi.setSystemTime(new Date(`2026-12-14T${time}:00.000Z`));
  const head = (headOid: string, over: Partial<PrSnapshot> = {}) => ({ ...pr("open"), headOid, ...over });

  it("is the first read, kept from poll to poll without republishing the card, until the head moves", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("10:00");
    const { s, links, events } = setup();
    const id = links[0]!.id;
    const seen = () => {
      const link = s.links.get(id);
      return link.kind === "pr" ? link.snapshot?.headSeenAt : null;
    };
    // The link is an hour old before its first read (a task just handed over, a restored board).
    at("11:00");
    s.links.setSnapshot(id, head("a"));
    expect(seen()).toBe("2026-12-14T11:00:00.000Z");
    events.length = 0;
    at("11:05");
    s.links.setSnapshot(id, head("a"));
    expect(events).toEqual([]);
    s.links.setSnapshot(id, head("a", { title: "Renamed" }));
    expect(seen()).toBe("2026-12-14T11:00:00.000Z");
    at("11:10");
    s.links.setSnapshot(id, head("b"));
    expect(seen()).toBe("2026-12-14T11:10:00.000Z");
  });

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

  it("is the head's recorded move, else the link's creation, after a snapshot stored before it was kept", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("10:00");
    const { s, db, links } = setup("review", [1, 2]);
    at("11:00");
    const [moved, still] = links.map((l) => l.id) as [string, string];
    for (const id of [moved, still]) s.links.setSnapshot(id, head("a"));
    s.links.setSnapshot(moved, head("b"));
    db.exec("UPDATE task_links SET snapshot_json = json_remove(snapshot_json, '$.headSeenAt')");
    at("12:00");
    for (const [id, oid, seen] of [
      [moved, "b", "2026-12-14T11:00:00.000Z"],
      [still, "a", "2026-12-14T10:00:00.000Z"],
    ] as const) {
      s.links.setSnapshot(id, head(oid));
      expect(s.links.get(id)).toMatchObject({ snapshot: { headSeenAt: seen } });
    }
  });
});

describe("linking a T3 Code thread twice", () => {
  it("makes it a follow-up when asked for as one, whichever link came first, and keeps one link", () => {
    const { s, task } = setup("in_progress", []);
    const thread = { environmentId: "env", threadId: "t-1", machine: { id: "m-1", name: "engine" } };
    // The machine's own link of a thread it started arrived before the answer that says it is a follow-up.
    s.links.add(task.id, { t3Thread: thread }, "user on engine");
    s.links.add(task.id, { t3Thread: thread }, "user", { role: "followup" });
    const threads = s.tasks.summary(task.id).links.filter((l) => l.kind === "t3_thread");
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ role: "followup", ref: { threadId: "t-1", machine: { id: "m-1" } } });
    // The other way round, a link without the role leaves it a follow-up.
    s.links.add(task.id, { t3Thread: thread }, "user on engine");
    expect(s.tasks.summary(task.id).links.find((l) => l.kind === "t3_thread")).toMatchObject({ role: "followup" });
  });
});

describe("linking a T3 Code thread again from another install of its machine", () => {
  it("puts it there, says so in the Logbook, and leaves it a follow-up", () => {
    const { s, task } = setup("in_progress", []);
    const thread = (id: string) => ({ environmentId: "env", threadId: "t-1", machine: { id, name: "engine" } });
    const { id } = s.links.add(task.id, { t3Thread: thread("old") }, "user", { role: "followup" });
    s.links.add(task.id, { t3Thread: thread("new") }, "claude-code");
    expect(s.links.get(id)).toMatchObject({ role: "followup", ref: thread("new") });
    expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({
      type: "link_updated",
      payload: { linkId: id, kind: "t3_thread", machine: "engine" },
    });
  });
});

describe("a session or thread linked again on another machine", () => {
  const on = (id: string, name = "engine") => ({ machine: { id, name } });
  const sessionId = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";
  const cases = [
    [
      "session",
      (...at: Parameters<typeof on>) => ({
        agentSession: { harness: "claude-code" as const, sessionId, cwd: "/work", ...on(...at) },
      }),
      { status: "busy" as const, inApp: false },
    ],
    [
      "thread",
      (...at: Parameters<typeof on>) => ({ t3Thread: { environmentId: "env", threadId: "t-1", ...on(...at) } }),
      { title: "Ship it", status: "working" as const },
    ],
  ] as const;

  it.each(cases)(
    "no longer has the %s's status from the one before, nor takes a late one",
    (_what, input, snapshot) => {
      const { s, task } = setup("in_progress", []);
      const { id } = s.links.add(task.id, { ...input("old"), label: "Implementing #7" }, "agent");
      const readAt = s.links.readStamp();
      s.links.setSnapshot(id, snapshot, { readAt, machineId: "old" });
      expect(agentAtWorkOn(s.tasks.summary(task.id))).not.toBeNull();

      // The same machine under another name is the same place.
      s.links.add(task.id, input("old", "renamed"), "agent");
      expect(s.links.get(id)).toMatchObject({ ref: on("old", "renamed"), snapshot });

      s.links.add(task.id, input("new"), "agent");
      s.links.setSnapshot(id, snapshot, { readAt, machineId: "old" });
      expect(s.links.get(id)).toMatchObject({ ref: on("new"), snapshot: null, label: "Implementing #7" });
      s.links.setSnapshot(id, snapshot, { readAt: s.links.readStamp(), machineId: "new" });
      expect(s.links.get(id)).toMatchObject({ snapshot });
    },
  );

  it.each(cases)("no longer says the %s waits for the user", (_what, input, snapshot) => {
    const { s, task } = setup("in_progress", []);
    const { id } = s.links.add(task.id, input("old"), "agent");
    s.links.setSnapshot(id, snapshot);
    s.links.setSnapshot(id, { ...snapshot, status: "input" });
    const waiting = () => s.notifications.list({}).items.filter((n) => n.kind.endsWith("_waiting") && !n.readAt);
    expect(waiting()).toHaveLength(1);
    s.links.add(task.id, input("new"), "agent");
    expect(waiting()).toEqual([]);
  });
});

describe("a T3 Code thread's title", () => {
  it("only its status had, from before it was kept as the label, stays when it is linked on another machine", () => {
    const { s, db, task } = setup("in_progress", []);
    const thread = (id: string) => ({
      t3Thread: { environmentId: "env", threadId: "th", machine: { id, name: "engine" } },
    });
    const { id } = s.links.add(task.id, thread("old"), "agent");
    db.prepare("UPDATE task_links SET snapshot_json = ? WHERE id = ?").run(
      JSON.stringify({ title: "Ship the thing", status: "working" }),
      id,
    );
    expect(s.links.get(id).label).toBeNull();
    s.links.add(task.id, thread("new"), "agent");
    expect(s.links.get(id)).toMatchObject({ label: "Ship the thing", snapshot: null });
    // Still the thread's own name, which follows it.
    s.links.setSnapshot(id, titled("Renamed"));
    expect(s.links.get(id).label).toBe("Renamed");
  });

  const titled = (title: string) => ({ title, status: "idle" as const });

  it("is kept as the link's label, and follows the thread when it is renamed", () => {
    const { s, task } = setup("in_progress", []);
    const { id } = s.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th" } }, "agent");
    s.links.setSnapshot(id, titled("New thread"));
    expect(s.links.get(id).label).toBe("New thread");
    s.links.setSnapshot(id, titled("Ship the thing"));
    expect(s.links.get(id).label).toBe("Ship the thing");
    // Forgotten with a restore, say: the name stays.
    s.links.setSnapshot(id, null);
    expect(s.links.get(id)).toMatchObject({ label: "Ship the thing", snapshot: null });
  });

  it("never replaces a label somebody gave", () => {
    const { s, task } = setup("in_progress", []);
    const thread = { t3Thread: { environmentId: "env", threadId: "th" }, label: "Planning #7" };
    const { id } = s.links.add(task.id, thread, "agent");
    s.links.setSnapshot(id, titled("One"));
    s.links.setSnapshot(id, titled("Two"));
    expect(s.links.get(id).label).toBe("Planning #7");
  });

  it("never replaces one somebody gave that reads the same as the title then", () => {
    const { s, task } = setup("in_progress", []);
    const thread = { t3Thread: { environmentId: "env", threadId: "th" }, label: "Planning #7" };
    const { id } = s.links.add(task.id, thread, "agent");
    s.links.setSnapshot(id, titled("Planning #7"));
    s.links.setSnapshot(id, titled("Renamed"));
    expect(s.links.get(id).label).toBe("Planning #7");
  });

  it("is still followed once the thread is linked again as a follow-up or on another machine", () => {
    const { s, task } = setup("in_progress", []);
    const ref = { environmentId: "env", threadId: "th" };
    const { id } = s.links.add(task.id, { t3Thread: ref }, "agent");
    s.links.setSnapshot(id, titled("One"));
    s.links.add(task.id, { t3Thread: { ...ref, machine: { id: "m", name: "engine" } } }, "agent", { role: "followup" });
    s.links.setSnapshot(id, titled("Two"));
    // What marks the label as the title is the board's own, not part of the ref.
    expect(s.links.get(id)).toMatchObject({ label: "Two", role: "followup" });
    expect(s.links.get(id)).toHaveProperty("ref", { ...ref, machine: { id: "m", name: "engine" } });
  });
});

describe("a snapshot read that comes back late", () => {
  it("is stored as of when it was asked for, and dropped when a later read is stored already", () => {
    const { s, task } = setup("in_progress", []);
    const link = s.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th" } }, "agent");
    const stored = () => s.tasks.summary(task.id).links.find((l) => l.id === link.id)!;
    s.links.setSnapshot(link.id, { title: "T", status: "working" }, { readAt: "2026-11-03T10:00:02.000Z" });
    expect(stored()).toMatchObject({ syncedAt: "2026-11-03T10:00:02.000Z", snapshot: { status: "working" } });
    // Asked for before the one above, answered after it.
    s.links.setSnapshot(link.id, { title: "T", status: "idle" }, { readAt: "2026-11-03T10:00:01.000Z" });
    expect(stored()).toMatchObject({ syncedAt: "2026-11-03T10:00:02.000Z", snapshot: { status: "working" } });
  });
});

describe("a thread's read asked before its run ended, as the board's clock steps back", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never counts as after the end, and one asked after the end still does", () => {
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
    // Until the clock is back past the end, a read ties with it, which counts as before: idle isn't taken at its word.
    vi.setSystemTime(new Date("2026-11-03T10:01:30.000Z"));
    s.links.setSnapshot(link.id, { title: "T", status: "idle" }, { readAt: s.links.readStamp() });
    expect(liveAgent(s, task.id)).toContain("may still be at work");
    vi.setSystemTime(new Date("2026-11-03T10:02:05.000Z"));
    s.links.setSnapshot(link.id, { title: "T", status: "idle" }, { readAt: s.links.readStamp() });
    expect(liveAgent(s, task.id)).toBeNull();
  });
});
