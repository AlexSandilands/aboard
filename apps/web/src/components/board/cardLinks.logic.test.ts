import type { AgentSessionSnapshot, PrSnapshot, T3ThreadSnapshot, TaskLink } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { activityLinks, cardLinks, cardPrAction, chipsWidthRem, fittingChips, prsWithAction } from "./cardLinks.logic";

const base = { taskId: "t", label: null, syncedAt: null, createdAt: "" };

const thread = (id: string, snapshot: Partial<T3ThreadSnapshot> | null, environmentId = "env"): TaskLink => ({
  ...base,
  id,
  kind: "t3_thread",
  url: `t3code://threads/${environmentId}/${id}`,
  ref: { environmentId, threadId: id },
  snapshot: snapshot ? { title: id, status: "done", ...snapshot } : null,
});

const pr = (id: string): TaskLink => ({
  ...base,
  id,
  kind: "pr",
  url: `https://github.com/o/r/pull/${id}`,
  ref: null,
  snapshot: null,
});

const other = (id: string): TaskLink => ({ ...base, id, kind: "url", url: `https://example.com/${id}` });

const ids = (links: TaskLink[]) => links.map((link) => link.id);

describe("cardLinks", () => {
  it("hides settled and archived threads", () => {
    const links = [
      thread("settled", { settled: true }),
      thread("archived", { archived: true }),
      thread("active", { status: "working" }),
    ];
    expect(ids(cardLinks(links))).toEqual(["active"]);
  });

  it("keeps threads without a snapshot, since they may be active", () => {
    expect(ids(cardLinks([thread("unknown", null)]))).toEqual(["unknown"]);
  });

  it("keeps PRs and drops links the card doesn't show", () => {
    const links = [
      other("u"),
      pr("1"),
      thread("t", {}),
      { ...base, id: "j", kind: "ticket", url: "J-1", ref: { system: "jira", key: "J-1" } } as TaskLink,
    ];
    expect(ids(cardLinks(links))).toEqual(["1", "t"]);
  });

  const at = (day: number) => `2026-01-0${day}T00:00:00Z`;

  it("shows every PR and only the most recently active thread, whatever machine it runs on", () => {
    const links = [
      thread("old", { status: "working", lastActivityAt: at(1) }, "laptop"),
      pr("1"),
      thread("newest", { status: "done", lastActivityAt: at(3) }, "engine"),
      pr("2"),
      thread("newer", { status: "working", lastActivityAt: at(2) }),
      pr("3"),
    ];
    expect(ids(cardLinks(links))).toEqual(["1", "2", "3", "newest"]);
  });

  it("prefers a thread waiting for the user to a newer quiet one", () => {
    const quiet = thread("quiet", { status: "working", lastActivityAt: at(3) });
    for (const status of ["input", "approval"] as const) {
      expect(ids(cardLinks([quiet, thread("waiting", { status, lastActivityAt: at(1) })]))).toEqual(["waiting"]);
    }
    expect(ids(cardLinks([quiet, thread("answered", { status: "input", settled: true })]))).toEqual(["quiet"]);
  });

  it("prefers the restarted thread to the older one that failed", () => {
    const links = [
      thread("failed", { status: "failed", lastActivityAt: at(1) }),
      thread("restarted", { status: "working", lastActivityAt: at(2) }),
    ];
    expect(ids(cardLinks(links))).toEqual(["restarted"]);
  });

  it("goes by when a thread was linked until its activity is known", () => {
    const links = [
      { ...thread("just-linked", null), createdAt: at(3) },
      thread("old", { status: "working", lastActivityAt: at(2) }),
    ];
    expect(ids(cardLinks(links))).toEqual(["just-linked"]);
  });

  it("shows no thread when all are settled, and nothing without links", () => {
    expect(ids(cardLinks([pr("1"), thread("a", { settled: true }), thread("b", { archived: true })]))).toEqual(["1"]);
    expect(cardLinks([])).toEqual([]);
  });
});

const session = (id: string, snapshot: AgentSessionSnapshot | null = null, createdAt = ""): TaskLink => ({
  ...base,
  id,
  kind: "agent_session",
  url: `agent-session://claude-code/${id}`,
  ref: { harness: "claude-code", sessionId: id, cwd: "C:\\Code" },
  snapshot,
  createdAt,
});

describe("cardLinks with agent sessions", () => {
  it("shows sessions on a task without a T3 thread", () => {
    expect(ids(cardLinks([pr("1"), session("s")]))).toEqual(["1", "s"]);
  });

  it("hides the Claude sessions a T3 thread runs, even a settled one", () => {
    expect(ids(cardLinks([session("s"), thread("t", { status: "working" })]))).toEqual(["t"]);
    expect(ids(cardLinks([session("s"), thread("t", { settled: true })]))).toEqual([]);
  });

  const independent = (id: string, status: AgentSessionSnapshot["status"], createdAt = ""): TaskLink => ({
    ...base,
    id,
    kind: "agent_session",
    url: `agent-session://antigravity/${id}`,
    ref: { harness: "antigravity", sessionId: id, cwd: "/code" },
    snapshot: { status, inApp: false },
    createdAt,
  });

  it("shows another CLI's session that waits for the user, beside a quiet or a settled T3 thread", () => {
    const quiet = thread("quiet", { status: "working", lastActivityAt: "2026-01-03T00:00:00Z" });
    const settled = thread("settled", { settled: true });
    for (const status of ["input", "approval"] as const) {
      const asking = independent("asking", status, "2026-01-01T00:00:00Z");
      expect(ids(cardLinks([quiet, asking]))).toEqual(["asking"]);
      expect(ids(activityLinks([quiet, asking]))).toEqual(["asking", "quiet"]);
      expect(ids(cardLinks([settled, asking]))).toEqual(["asking"]);
    }
  });

  it("ranks another CLI's working session with the threads, and leaves out one that stopped", () => {
    const quiet = thread("quiet", { status: "done", lastActivityAt: "2026-01-01T00:00:00Z" });
    expect(ids(cardLinks([quiet, independent("busy", "busy", "2026-01-02T00:00:00Z")]))).toEqual(["busy"]);
    expect(ids(activityLinks([quiet, independent("stopped", "not_running")]))).toEqual(["quiet"]);
    expect(ids(cardLinks([thread("settled", { settled: true }), independent("ended", "finished")]))).toEqual([]);
  });

  const codex = (id: string, snapshot: AgentSessionSnapshot | null, createdAt = ""): TaskLink => ({
    ...base,
    id,
    kind: "agent_session",
    url: `agent-session://codex/${id}`,
    ref: { harness: "codex", sessionId: id, cwd: "/code" },
    snapshot,
    createdAt,
  });

  it("leaves out a Codex session that T3 Code runs, or may run, beside an active or a settled thread", () => {
    const active = thread("active", { status: "done", lastActivityAt: "2026-01-01T00:00:00Z" });
    const settled = thread("settled", { settled: true });
    const snapshots: (AgentSessionSnapshot | null)[] = [
      { status: "running", inApp: true },
      { status: "unknown", inApp: false },
      null,
    ];
    for (const snapshot of snapshots) {
      const own = codex("own", snapshot, "2026-01-02T00:00:00Z");
      expect(ids(cardLinks([active, own]))).toEqual(["active"]);
      expect(ids(activityLinks([active, own]))).toEqual(["active"]);
      expect(ids(cardLinks([settled, own]))).toEqual([]);
      expect(ids(activityLinks([settled, own]))).toEqual([]);
      expect(ids(cardLinks([own]))).toEqual(["own"]);
    }
  });

  it("prefers a newer Codex session running in a terminal to an older thread that failed, and not the reverse", () => {
    const running = codex("running", { status: "running", inApp: false }, "2026-01-02T00:00:00Z");
    const failed = (day: number) => thread("failed", { status: "failed", lastActivityAt: `2026-01-0${day}T00:00:00Z` });
    expect(ids(activityLinks([failed(1), running]))).toEqual(["running", "failed"]);
    expect(ids(activityLinks([failed(3), running]))).toEqual(["failed", "running"]);
  });

  it("shows one session: waiting, else the newest live one, else the newest that stopped", () => {
    const stopped = session("stopped", { status: "not_running", inApp: false }, "2026-01-03T00:00:00Z");
    const older = session("older", { status: "not_running", inApp: false }, "2026-01-01T00:00:00Z");
    const busy = session("busy", { status: "busy", inApp: false }, "2026-01-02T00:00:00Z");
    const waiting = session("waiting", { status: "input", inApp: false }, "2026-01-01T00:00:00Z");
    expect(ids(cardLinks([older, stopped, busy, waiting]))).toEqual(["waiting"]);
    expect(ids(cardLinks([older, stopped, busy]))).toEqual(["busy"]);
    expect(ids(cardLinks([older, stopped]))).toEqual(["stopped"]);
    const idle = session("idle", { status: "idle", inApp: false }, "2026-01-04T00:00:00Z");
    const unknown = session("unknown", null, "2026-01-05T00:00:00Z");
    expect(ids(activityLinks([stopped, idle, unknown, busy]))).toEqual(["busy", "unknown", "idle", "stopped"]);
    expect(ids(activityLinks([older, stopped, busy, waiting]))).toEqual(["waiting", "busy", "stopped", "older"]);
  });
});

describe("fittingChips", () => {
  it("shows all of them when they fit exactly, without a +N", () => {
    for (const total of [0, 1, 2, 8]) expect(fittingChips(total, chipsWidthRem(total))).toBe(total);
  });

  it("keeps the last place for the +N when they don't", () => {
    expect(fittingChips(8, chipsWidthRem(3))).toBe(2);
    expect(fittingChips(2, chipsWidthRem(1))).toBe(0);
    expect(fittingChips(8, 0)).toBe(0);
  });

  it("allows for sub-pixel rounding", () => {
    expect(fittingChips(3, chipsWidthRem(3) - 0.005)).toBe(3);
  });
});

describe("prsWithAction", () => {
  const open = (id: string, snapshot: Partial<PrSnapshot>): TaskLink => ({
    ...base,
    id,
    kind: "pr",
    url: `https://github.com/o/r/pull/${id}`,
    ref: { host: "github.com", repo: "o/r", number: Number(id) },
    snapshot: { state: "open", mergeable: "mergeable", checks: "passing", ...snapshot } as PrSnapshot,
  });
  const ready = open("1", { canMerge: true, mergeMethods: ["squash"] });
  const failing = open("2", { checks: "failing", headRef: "work", headOid: "abc" });
  const waiting = open("3", { checks: "pending" });
  const task = { kind: "task", archivedAt: null, status: "review", links: [ready, failing, waiting] } as const;

  it("keeps a PR to merge or fix, and lets go of one that offers neither", () => {
    expect(ids(prsWithAction({ ...task, links: [...task.links, thread("t", {})] }, true))).toEqual(["1", "2"]);
    expect(prsWithAction({ ...task, links: [pr("4")] }, true)).toEqual([]);
  });

  it("offers Merge in Review only, and nothing once the task is done", () => {
    expect(ids(prsWithAction({ ...task, links: [...task.links], status: "in_progress" }, true))).toEqual(["2"]);
    expect(prsWithAction({ ...task, links: [...task.links], status: "done" }, true)).toEqual([]);
  });

  it("offers no fix on an epic or an archived task", () => {
    expect(ids(prsWithAction({ ...task, links: [failing], kind: "epic" }, true))).toEqual([]);
    expect(ids(prsWithAction({ ...task, links: [failing], archivedAt: "2026-01-01T00:00:00Z" }, true))).toEqual([]);
  });

  it("offers no Merge where cards don't have it, and Fix all the same", () => {
    expect(ids(prsWithAction({ ...task, links: [...task.links] }, false))).toEqual(["2"]);
  });
});

describe("cardPrAction", () => {
  it("leaves off Merge alone", () => {
    const merge = { kind: "merge", action: "merge" } as const;
    expect(cardPrAction({ primary: merge }, true)).toEqual(merge);
    expect(cardPrAction({ primary: merge }, false)).toBeNull();
    expect(cardPrAction({ primary: { kind: "merge", action: "auto" } }, false)).toBeNull();
    const others = [{ kind: "fix" }, { kind: "sail", state: "fixing" }, { kind: "sail", state: "gave_up" }] as const;
    for (const primary of others) expect(cardPrAction({ primary }, false)).toEqual(primary);
  });
});
