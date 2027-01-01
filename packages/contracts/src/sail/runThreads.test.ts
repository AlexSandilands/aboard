import { describe, expect, it } from "vitest";
import {
  AGENT_WAIT_CEILING_MS,
  agentAtWorkOn,
  JUST_STARTED_MS,
  liveAgentLinks,
  implementingThread,
  PR_SETTLE_MS,
  prAgentWait,
  type AgentHandoff,
} from "./runThreads.ts";
import type { T3ThreadSnapshot, TaskLink } from "../schemas.ts";
import { type AgentHarness, type AgentSessionSnapshot } from "../providers/agentSessions.ts";

const NOW = Date.parse("2026-11-03T12:00:00Z");

let n = 0;
function thread(
  id: string,
  extra: { role?: "followup"; snapshot?: Partial<T3ThreadSnapshot> | null; createdAt?: string; syncedAt?: string } = {},
): TaskLink {
  n += 1;
  return {
    id: `link-${id}`,
    taskId: "task",
    kind: "t3_thread",
    url: `t3code://threads/env/${id}`,
    label: null,
    syncedAt: extra.syncedAt ?? null,
    createdAt: extra.createdAt ?? "2026-11-03T08:00:00Z",
    ref: { environmentId: "env", threadId: id },
    snapshot: extra.snapshot === null ? null : { title: id, status: "idle", ...extra.snapshot },
    ...(extra.role ? { role: extra.role } : {}),
  };
}

function pr(headRef: string | null, state: "open" | "draft" | "merged" | "closed" = "open"): TaskLink {
  n += 1;
  return {
    id: `pr-${n}`,
    taskId: "task",
    kind: "pr",
    url: `https://github.com/o/r/pull/${n}`,
    label: null,
    syncedAt: null,
    createdAt: "2026-11-03T09:00:00Z",
    ref: null,
    snapshot: {
      state,
      title: "PR",
      checks: "none",
      reviewDecision: null,
      mergeable: "unknown",
      headRef,
      updatedAt: null,
    },
  };
}

const idOf = (links: TaskLink[]) => {
  const found = implementingThread({ links }, NOW);
  return found?.ref.threadId ?? null;
};

describe("implementingThread", () => {
  it("prefers the thread on an open PR's branch over a newer idle one", () => {
    const links = [
      thread("impl", { snapshot: { branch: "feat/x", status: "done" } }),
      thread("later", { snapshot: { branch: "other", status: "idle" } }),
      pr("feat/x"),
    ];
    expect(idOf(links)).toBe("impl");
  });
});

function session(id: string, status: "busy" | "idle" | "running"): TaskLink {
  return {
    id: `session-${id}`,
    taskId: "task",
    kind: "agent_session",
    url: `agent-session://${id}`,
    label: null,
    syncedAt: null,
    createdAt: "2026-11-03T08:00:00Z",
    ref: { harness: "claude-code", sessionId: "00000000-0000-4000-8000-000000000000", cwd: "/work" },
    snapshot: { status, inApp: false },
  };
}

describe("agentAtWorkOn", () => {
  it("is a busy thread or session, so no second agent starts, and no follow-up, settled or idle one", () => {
    const working = { snapshot: { status: "working" as const } };
    const resting = [
      thread("ask", { role: "followup", ...working }),
      thread("old", { snapshot: { status: "working", settled: true } }),
      session("b", "idle"),
      session("c", "running"),
    ];
    const atWork = (...links: TaskLink[]) => agentAtWorkOn({ links: [...links, ...resting] }, NOW)?.id ?? null;
    expect([atWork(thread("impl", working)), atWork(session("a", "busy")), atWork()]).toEqual([
      "link-impl",
      "session-a",
      null,
    ]);
  });
});

describe("prAgentWait", () => {
  it("lets a PR's head settle, then waits for a busy agent, but not for ever", () => {
    const wait = (sinceHead: number, ...links: TaskLink[]) =>
      prAgentWait({
        task: { links, status: "review", review: null },
        autoReview: false,
        runs: [],
        headSince: NOW - sinceHead,
        now: NOW,
      });
    expect(wait(PR_SETTLE_MS - 1)).toEqual({ until: NOW + 1 });
    expect(wait(PR_SETTLE_MS)).toBeNull();
    const busy = session("a", "busy");
    expect(wait(PR_SETTLE_MS, busy)).toEqual({ until: NOW - PR_SETTLE_MS + AGENT_WAIT_CEILING_MS });
    expect(wait(AGENT_WAIT_CEILING_MS, busy)).toBeNull();
  });
});

describe("liveAgentLinks: a planning chat whose turn is over", () => {
  const LINKED = "2026-11-03T08:00:00Z";
  const READ = "2026-11-03T11:00:00.000Z";
  const ENDED = "2026-11-03T10:00:00.000Z";

  /** A task's session as a machine's reader says it, read long after it was linked unless told otherwise. */
  const cli = (
    harness: AgentHarness,
    status: AgentSessionSnapshot["status"] | null,
    over: { inApp?: boolean; id?: string; syncedAt?: string; machine?: string } = {},
  ): TaskLink => {
    const base = session(over.id ?? "a", "idle") as Extract<TaskLink, { kind: "agent_session" }>;
    const machine = over.machine ?? "engine";
    return {
      ...base,
      createdAt: LINKED,
      syncedAt: status === null ? null : (over.syncedAt ?? READ),
      ref: { ...base.ref, harness, sessionId: `s-${over.id ?? "a"}`, machine: { id: machine, name: machine } },
      snapshot: status === null ? null : { status, inApp: over.inApp ?? false },
    };
  };
  const t3 = (
    harness: AgentHarness | null,
    status: T3ThreadSnapshot["status"],
    extra: { id?: string; syncedAt?: string } = {},
  ): TaskLink => {
    const id = extra.id ?? "t";
    const base = thread(id, { snapshot: { status, harness }, createdAt: LINKED, syncedAt: extra.syncedAt ?? READ });
    return {
      ...base,
      ref: { environmentId: "env", threadId: id, machine: { id: "engine", name: "engine" } },
    } as TaskLink;
  };
  const held = (links: TaskLink[], handoffs: AgentHandoff[] = []) =>
    liveAgentLinks({ links }, handoffs).map((l) => l.id);

  const chats: Array<[string, TaskLink[], TaskLink[]]> = [
    [
      "Claude Code in T3 Code",
      [t3("claude-code", "working"), cli("claude-code", "busy", { inApp: true })],
      [t3("claude-code", "done"), cli("claude-code", "idle", { inApp: true })],
    ],
    [
      // Its log couldn't be read, so all it says is that T3 Code has the thread loaded.
      "Codex in T3 Code",
      [t3("codex", "working"), cli("codex", "running", { inApp: true })],
      [t3("codex", "done"), cli("codex", "running", { inApp: true })],
    ],
    ["Antigravity in T3 Code", [t3("antigravity", "working")], [t3("antigravity", "done")]],
    ["Claude Code in a terminal", [cli("claude-code", "busy")], [cli("claude-code", "idle")]],
    ["Codex in a terminal", [cli("codex", "busy")], [cli("codex", "idle")]],
    ["Antigravity in a terminal", [cli("antigravity", "busy")], [cli("antigravity", "idle")]],
  ];
  it.each(chats)("%s holds the task while its turn runs, and not once it is over", (_name, working, over) => {
    expect(held(working)).not.toEqual([]);
    expect(held(over)).toEqual([]);
  });

  const waits: Array<[string, TaskLink[]]> = [
    ["busy", [cli("claude-code", "busy")]],
    ["waiting for an answer", [cli("antigravity", "input")]],
    ["waiting for a permission", [cli("antigravity", "approval")]],
    ["only known to be open", [cli("codex", "running")]],
    ["unknown", [cli("antigravity", "unknown")]],
    ["never read", [cli("codex", null)]],
    ["busy though its thread says done", [t3("claude-code", "done"), cli("claude-code", "busy", { inApp: true })]],
    ["of another CLI than the thread", [t3("claude-code", "done"), cli("codex", "running", { inApp: true })]],
    ["beside a thread whose CLI isn't known", [t3(null, "done"), cli("codex", "running", { inApp: true })]],
    ["on another machine", [t3("codex", "done"), cli("codex", "running", { inApp: true, machine: "bridge" })]],
    ["in a terminal beside a thread", [t3("codex", "done"), cli("codex", "running")]],
  ];
  it.each(waits)("waits for a session that is %s", (_name, links) => {
    expect(held(links)).toEqual(["session-a"]);
  });

  it("doesn't take the idle of a session that was only just linked: its first turn may not have begun", () => {
    const at = (ms: number) => new Date(Date.parse(LINKED) + ms).toISOString();
    expect(held([cli("claude-code", "idle", { syncedAt: at(1000) })])).toEqual(["session-a"]);
    expect(held([cli("claude-code", "idle", { syncedAt: at(JUST_STARTED_MS) })])).toEqual(["session-a"]);
    expect(held([cli("claude-code", "idle", { syncedAt: at(JUST_STARTED_MS + 1) })])).toEqual([]);
  });

  it.each(["idle", "running"] as const)(
    "doesn't let a thread speak for a session that is %s and got work, or was linked, since the thread was read",
    (status) => {
      const links = [
        t3("claude-code", "done", { syncedAt: ENDED }),
        cli("claude-code", status, { inApp: true, syncedAt: ENDED }),
      ];
      const handoff = [{ threadUrl: null, sessionId: "S-A", endedAt: ENDED }];
      expect(held(links)).toEqual([]);
      expect(held(links, handoff)).toEqual(["session-a"]);
      const [chat, own] = links;
      expect(held([chat!, { ...own!, createdAt: ENDED }])).toEqual(["session-a"]);
      const since = [t3("claude-code", "done"), cli("claude-code", status, { inApp: true })];
      expect(held(since, handoff)).toEqual([]);
    },
  );
});
