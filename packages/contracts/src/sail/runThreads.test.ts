import { describe, expect, it } from "vitest";
import type { SailRun } from "./sail.ts";
import type { TaskReviewSummary } from "../reviews/reviews.ts";
import {
  AGENT_WAIT_CEILING_MS,
  JUST_STARTED_MS,
  PR_SETTLE_MS,
  agentAtWorkOn,
  busyLinks,
  countAgents,
  linkedAgents,
  leftBehind,
  liveAgentLinks,
  implementingThread,
  outForReview,
  prAgentWait,
  type AgentHandoff,
  type PrAgentWaitInput,
  type RunAgent,
} from "./runThreads.ts";
import type { T3ThreadSnapshot, TaskLink } from "../schemas.ts";
import { AGENT_HARNESSES, type AgentHarness, type AgentSessionSnapshot } from "../providers/agentSessions.ts";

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

describe("outForReview", () => {
  const review = { state: "clean" } as TaskReviewSummary;
  const task = { status: "review", review } as const;

  it("says a task in Review has its PR open and no local round going", () => {
    expect(outForReview({ ...task, links: [pr("feat/x")] }, true)).toBe(true);
    expect(outForReview({ ...task, links: [pr("feat/x")], review: null }, true)).toBe(true);
    expect(outForReview({ ...task, links: [pr("feat/x")], status: "in_progress" }, true)).toBe(false);
    for (const links of [[], [pr("feat/x", "draft")], [pr("feat/x", "merged")], [pr("feat/x", "closed")]]) {
      expect(outForReview({ ...task, links }, true)).toBe(false);
    }
    for (const state of ["pending", "running", "stalled"] as const) {
      expect(outForReview({ ...task, links: [pr("feat/x")], review: { ...review, state } }, true)).toBe(false);
    }
  });

  it("waits for no round after a manual one's fixes, with auto-review off", () => {
    // Its major findings are resolved, with rounds left: only auto-review opens the next one.
    const fixed = { ...review, state: "fixed", round: 1, maxRounds: 3 } as const;
    expect(outForReview({ ...task, links: [pr("feat/x")], review: fixed }, true)).toBe(false);
    expect(outForReview({ ...task, links: [pr("feat/x")], review: fixed }, false)).toBe(true);
    // One asked for and still going is waited for either way.
    expect(outForReview({ ...task, links: [pr("feat/x")], review: { ...review, state: "running" } }, false)).toBe(
      false,
    );
  });
});

describe("liveAgentLinks: a thread's word against the run that handed it work", () => {
  const ended = "2026-11-03T10:00:00.000Z";
  const handoff = (id: string) => [{ threadUrl: `t3code://threads/env/${id}`, sessionId: null, endedAt: ended }];
  const live = (syncedAt: string) =>
    liveAgentLinks({ links: [thread("a", { syncedAt, snapshot: { status: "idle" } })] }, handoff("a")).length > 0;

  it("takes an idle asked for after the run ended as the thread's word", () => {
    expect(live("2026-11-03T10:00:00.001Z")).toBe(false);
  });

  it("doesn't take one asked for in the same millisecond the run ended: it may be from before the end", () => {
    expect(live(ended)).toBe(true);
  });

  it("doesn't take one asked for before the run ended", () => {
    expect(live("2026-11-03T09:59:59.999Z")).toBe(true);
  });
});

describe("implementingThread", () => {
  it("skips a newer busy follow-up for the thread that did the work", () => {
    const links = [
      thread("impl", { snapshot: { status: "done" } }),
      thread("ask", { role: "followup", snapshot: { status: "working" } }),
    ];
    expect(idOf(links)).toBe("impl");
  });

  it("returns null when every thread is a follow-up or archived", () => {
    expect(idOf([thread("ask", { role: "followup" }), thread("old", { snapshot: { archived: true } })])).toBeNull();
    expect(idOf([])).toBeNull();
  });

  it("prefers the thread on an open PR's branch over a newer idle one", () => {
    const links = [
      thread("impl", { snapshot: { branch: "feat/x", status: "done" } }),
      thread("later", { snapshot: { branch: "other", status: "idle" } }),
      pr("feat/x"),
    ];
    expect(idOf(links)).toBe("impl");
  });

  it("prefers a newer busy thread on another branch over an idle one on the PR's branch", () => {
    const links = [
      thread("old", { snapshot: { branch: "feat/x", status: "done" } }),
      thread("working", { snapshot: { branch: "other", status: "working" } }),
      pr("feat/x"),
    ];
    expect(idOf(links)).toBe("working");
  });

  it("ignores the branch of a merged PR", () => {
    const links = [thread("impl", { snapshot: { branch: "feat/x" } }), thread("later"), pr("feat/x", "merged")];
    expect(idOf(links)).toBe("later");
  });

  it("never picks a follow-up even on the PR's branch", () => {
    const links = [
      thread("impl", { snapshot: { branch: "other" } }),
      thread("ask", { role: "followup", snapshot: { branch: "feat/x" } }),
      pr("feat/x"),
    ];
    expect(idOf(links)).toBe("impl");
  });

  it("without a PR, takes the newest busy thread, else the newest", () => {
    const busy = [thread("a", { snapshot: { status: "working" } }), thread("b", { snapshot: { status: "done" } })];
    expect(idOf(busy)).toBe("a");
    const idle = [thread("a", { snapshot: { status: "done" } }), thread("b", { snapshot: { status: "idle" } })];
    expect(idOf(idle)).toBe("b");
  });

  it("counts a settled thread as not busy, and a just-linked one without a snapshot as busy", () => {
    expect(
      idOf([
        thread("a", { snapshot: { status: "working", settled: true } }),
        thread("b", { snapshot: { status: "done" } }),
      ]),
    ).toBe("b");
    const fresh = thread("fresh", { snapshot: null, createdAt: new Date(NOW - 30_000).toISOString() });
    expect(idOf([fresh, thread("b", { snapshot: { status: "done" } })])).toBe("fresh");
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

function run(extra: Partial<SailRun>): SailRun {
  return {
    id: "run",
    automation: "start_planned",
    taskId: "task",
    projectId: "p",
    dedupeKey: "k",
    status: "succeeded",
    summary: "",
    dryRun: false,
    runner: "headless",
    sessionId: null,
    threadUrl: null,
    worktreePath: null,
    costUsd: null,
    detail: null,
    exitCode: null,
    error: null,
    deferred: null,
    needsAttention: false,
    dismissedAt: null,
    output: null,
    model: null,
    createdAt: "2026-11-03T11:00:00Z",
    startedAt: "2026-11-03T11:00:00Z",
    finishedAt: "2026-11-03T11:00:00Z",
    updatedAt: "2026-11-03T11:00:00Z",
    ...extra,
  };
}

describe("busyLinks and agentAtWorkOn", () => {
  it("counts busy threads and sessions, not follow-ups, settled threads or idle and merely running sessions", () => {
    const links = [
      thread("impl", { snapshot: { status: "working" } }),
      thread("ask", { role: "followup", snapshot: { status: "working" } }),
      thread("old", { snapshot: { status: "working", settled: true } }),
      session("a", "busy"),
      session("b", "idle"),
      session("c", "running"),
    ];
    expect(busyLinks({ links }, NOW).map((l) => l.id)).toEqual(["link-impl", "session-a"]);
    // agentAtWorkOn still gives the newest of them.
    expect(agentAtWorkOn({ links }, NOW)?.id).toBe("session-a");
    expect(agentAtWorkOn({ links: [session("b", "idle")] }, NOW)).toBeNull();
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

  it.each(["not_running", "finished", "failed"] as const)("a session that is %s doesn't hold it", (status) => {
    expect(held([cli("codex", status)])).toEqual([]);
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

  it("lets a thread speak for one session only, first for the one that is done anyway", () => {
    const open = cli("codex", "running", { id: "open", inApp: true });
    const idle = cli("codex", "idle", { id: "idle", inApp: true });
    for (const links of [
      [t3("codex", "done"), open, idle],
      [t3("codex", "done"), idle, open],
    ])
      expect(held(links)).toEqual(["session-open"]);
    expect(held([t3("codex", "done"), t3("codex", "done", { id: "u" }), open, idle])).toEqual([]);
  });

  it.each(["working", "waiting", "input", "approval"] as const)(
    "waits for a thread that is %s while its session reads idle",
    (status) => {
      expect(held([t3("claude-code", status), cli("claude-code", "idle", { inApp: true })])).toEqual(["link-t"]);
    },
  );

  it("doesn't take the idle of a session that was only just linked: its first turn may not have begun", () => {
    const at = (ms: number) => new Date(Date.parse(LINKED) + ms).toISOString();
    expect(held([cli("claude-code", "idle", { syncedAt: at(1000) })])).toEqual(["session-a"]);
    expect(held([cli("claude-code", "idle", { syncedAt: at(JUST_STARTED_MS) })])).toEqual(["session-a"]);
    expect(held([cli("claude-code", "idle", { syncedAt: at(JUST_STARTED_MS + 1) })])).toEqual([]);
  });

  it("doesn't take an idle read before the last run on the session ended", () => {
    const handoff = [{ threadUrl: null, sessionId: "S-A", endedAt: ENDED }];
    expect(held([cli("claude-code", "idle", { syncedAt: ENDED })], handoff)).toEqual(["session-a"]);
    expect(held([cli("claude-code", "idle")], handoff)).toEqual([]);
  });

  it("doesn't let a thread speak for a session read since: T3 Code couldn't be asked then", () => {
    const before = t3("codex", "done", { syncedAt: ENDED });
    expect(held([before, cli("codex", "running", { inApp: true })])).toEqual(["session-a"]);
    expect(held([t3("codex", "done"), cli("codex", "running", { inApp: true, syncedAt: ENDED })])).toEqual([]);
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

  it("takes a thread's word for its session only when it is from after the last run on the thread", () => {
    const links = [t3("codex", "done", { syncedAt: ENDED }), cli("codex", "running", { inApp: true })];
    const handoff = [{ threadUrl: "t3code://threads/env/t", sessionId: null, endedAt: ENDED }];
    expect(held(links, handoff)).toContain("link-t");
  });
});

describe("linkedAgents", () => {
  it("counts every agent that isn't done, but no thread here the poll lost sight of", () => {
    const fresh = new Date(NOW).toISOString();
    const links = [
      thread("ask", { role: "followup", snapshot: { status: "working" }, syncedAt: fresh }),
      thread("lost", { snapshot: { status: "working" }, syncedAt: "2026-11-01T00:00:00Z" }),
      thread("done", { snapshot: { status: "done" }, syncedAt: fresh }),
      session("a", "busy"),
      session("b", "idle"),
      session("c", "running"),
    ];
    expect(linkedAgents({ links }, NOW).map((l) => l.id)).toEqual(["link-ask", "session-a", "session-c"]);
  });
});

describe("countAgents", () => {
  const ENGINE = "engine";
  const on = (link: TaskLink, machine = ENGINE): TaskLink =>
    ({ ...link, ref: { ...(link as { ref: object }).ref, machine: { id: machine, name: machine } } }) as TaskLink;
  const t3 = (id: string, status: T3ThreadSnapshot["status"] = "working", extra: Partial<T3ThreadSnapshot> = {}) =>
    on(thread(id, { snapshot: { status, ...extra } }));
  const cli = (
    id: string,
    over: { harness?: AgentHarness; status?: AgentSessionSnapshot["status"]; inApp?: boolean } = {},
  ): TaskLink => {
    const base = session(id, "busy") as Extract<TaskLink, { kind: "agent_session" }>;
    return on({
      ...base,
      ref: { ...base.ref, harness: over.harness ?? "claude-code", sessionId: `S-${id}` },
      snapshot: { status: over.status ?? "busy", inApp: over.inApp ?? false },
    });
  };
  const count = (tasks: TaskLink[][], { runs = [], headless = 0 }: { runs?: RunAgent[]; headless?: number } = {}) =>
    countAgents({ tasks: tasks.map((links) => ({ links })), runs, headless, machine: ENGINE }, NOW);

  it("counts headless runs, which the machine reports whatever their provider", () => {
    expect(count([])).toBe(0);
    expect(count([], { headless: 3 })).toBe(3);
  });

  it.each(Object.keys(AGENT_HARNESSES) as AgentHarness[])(
    "counts a %s session at work in a terminal, and with a thread once",
    (harness) => {
      expect(count([[cli("a", { harness })]])).toBe(1);
      expect(count([[cli("a", { harness, status: "running" })]])).toBe(1);
      expect(count([[t3("t"), cli("a", { harness, inApp: true })]])).toBe(1);
      expect(count([[t3("t"), cli("a", { harness })]])).toBe(2);
    },
  );

  it("counts threads that work or wait, the user's follow-ups too, and none that is done", () => {
    expect(count([[t3("a"), t3("b", "waiting")], [t3("c", "approval")]])).toBe(3);
    expect(count([[on(thread("ask", { role: "followup", snapshot: { status: "working" } }))]])).toBe(1);
    expect(
      count([[t3("a", "idle"), t3("b", "working", { archived: true }), t3("c", "working", { settled: true })]]),
    ).toBe(0);
    expect(
      count([[cli("a", { status: "idle" }), cli("b", { status: "finished" }), cli("c", { status: "not_running" })]]),
    ).toBe(0);
  });

  it("counts an app's session whose thread isn't at work, and each one beyond the threads", () => {
    expect(count([[t3("t", "idle"), cli("a", { inApp: true })]])).toBe(1);
    expect(count([[t3("t"), cli("a", { inApp: true }), cli("b", { inApp: true })]])).toBe(2);
  });

  it("goes by the thread for an app's session that only says it is open, as Codex's does in T3 Code", () => {
    const open = cli("a", { harness: "codex", status: "running", inApp: true });
    for (const done of [
      t3("t", "idle", { harness: "codex" }),
      t3("t", "done"),
      t3("t", "working", { harness: "codex", settled: true }),
      t3("t", "working", { harness: "codex", archived: true }),
    ])
      expect(count([[done, open]])).toBe(0);
    expect(count([[t3("t", "working", { harness: "codex" }), open]])).toBe(1);
    // An older one of the task's, whose thread is done, beside the one at work.
    expect(count([[t3("old", "idle", { harness: "codex" }), t3("t", "working", { harness: "codex" }), open]])).toBe(1);
    // In a terminal it counts until it is closed, and so does one no thread speaks for.
    expect(count([[t3("t", "idle", { harness: "codex" }), cli("b", { harness: "codex", status: "running" })]])).toBe(1);
    expect(count([[open]])).toBe(1);
    expect(count([[t3("t", "idle", { harness: "claude-code" }), open]])).toBe(1);
  });

  it("lets a thread speak for one open session only, on whichever of its tasks", () => {
    const codex = (id: string) => cli(id, { harness: "codex", status: "running", inApp: true });
    const working = t3("t", "working", { harness: "codex" });
    const idle = t3("t", "idle", { harness: "codex" });
    expect(count([[working, codex("a"), codex("b")]])).toBe(2);
    expect(count([[idle, codex("a"), codex("b")]])).toBe(1);
    expect(count([[working, t3("u", "idle", { harness: "codex" }), codex("a"), codex("b")]])).toBe(1);
    expect(
      count([
        [idle, codex("a")],
        [idle, codex("b")],
      ]),
    ).toBe(1);
    // The one at work needs the thread that is; the open one can have either.
    const busy = cli("busy", { harness: "codex", inApp: true });
    expect(count([[working, t3("u", "idle", { harness: "codex" }), codex("a"), busy]])).toBe(1);
  });

  it("never takes one CLI's session for the agent of another's thread", () => {
    const claude = t3("t", "working", { harness: "claude-code" });
    expect(count([[claude, cli("a", { harness: "codex", status: "running", inApp: true })]])).toBe(2);
    expect(count([[claude, cli("a", { harness: "antigravity", inApp: true })]])).toBe(2);
    expect(count([[claude, cli("a", { inApp: true })]])).toBe(1);
  });

  it("takes a thread linked to several tasks for one session's, and pairs as many as it can", () => {
    const [shared, own] = [t3("shared"), t3("own")];
    const [a, b] = [cli("a", { inApp: true }), cli("b", { inApp: true })];
    expect(
      count([
        [shared, a],
        [shared, b],
      ]),
    ).toBe(2);
    // The first could be of either, the second only of the shared one.
    expect(
      count([
        [shared, own, a],
        [shared, b],
      ]),
    ).toBe(2);
    expect(
      count([
        [own, shared, a],
        [shared, b],
      ]),
    ).toBe(2);
  });

  it("counts one linked to several tasks or boards once", () => {
    expect(count([[t3("t"), cli("a", { inApp: true })], [t3("t")], [cli("a", { inApp: true })]])).toBe(1);
  });

  it("counts a run with its session or thread once, before and after the machine has said it has it", () => {
    const runs = [{ sessionId: "s-a", threadUrl: null }];
    expect(count([[cli("a")]], { runs, headless: 1 })).toBe(1);
    expect(count([[cli("a")]], { runs, headless: 0 })).toBe(1);
    const starting = [{ sessionId: null, threadUrl: "t3code://threads/env/t" }];
    expect(count([[t3("t"), cli("b", { inApp: true })]], { runs: starting, headless: 1 })).toBe(1);
  });

  it("leaves out what is linked on another machine", () => {
    expect(count([[on(thread("t", { snapshot: { status: "working" } }), "bridge"), session("a", "busy")]])).toBe(0);
  });
});

describe("prAgentWait", () => {
  const SUBMITTED = "2026-11-03T11:50:00Z";
  const minorsLeft: TaskReviewSummary = {
    state: "clean",
    round: 1,
    maxRounds: 3,
    open: { blocking: 0, major: 0, minor: 1, nit: 0 },
    byBoard: false,
    verifiedOnPr: false,
    completedAt: SUBMITTED,
  };
  const HEAD = Date.parse("2026-11-03T11:40:00Z");
  type Over = Partial<PrAgentWaitInput> & { links?: TaskLink[] };
  const waitOf = (over: Over = {}) => {
    const { links = [], ...rest } = over;
    return prAgentWait({
      task: { links, status: "review", review: minorsLeft },
      autoReview: true,
      runs: [],
      headSince: HEAD,
      now: NOW,
      ...rest,
    });
  };
  const wait = (over: Over = {}) => waitOf(over) !== null;

  it("says when the wait ends by itself, for the ones that do", () => {
    expect(waitOf({ headSince: NOW - 30_000 })).toEqual({ until: NOW - 30_000 + PR_SETTLE_MS });
    expect(waitOf({ links: [session("s", "busy")] })).toEqual({ until: Date.parse(SUBMITTED) + AGENT_WAIT_CEILING_MS });
    expect(waitOf({ task: { links: [], status: "in_progress", review: null } })).toEqual({ until: null });
  });

  it("doesn't wait on an idle task with minors left open", () => {
    expect(wait({ links: [thread("impl", { snapshot: { status: "done" } }), session("s", "idle")] })).toBe(false);
  });

  it("waits while the local loop runs", () => {
    expect(wait({ task: { links: [], status: "in_progress", review: null } })).toBe(true);
    expect(wait({ task: { links: [], status: "review", review: { ...minorsLeft, state: "running" } } })).toBe(true);
  });

  /** A thread the live poll read a minute ago. */
  const seen = (id: string, status: T3ThreadSnapshot["status"], syncedAt = "2026-11-03T11:59:00Z"): TaskLink => ({
    ...thread(id, { snapshot: { status } }),
    syncedAt,
  });

  it("waits while a thread or session of the task's is busy, with auto-review on or off", () => {
    expect(wait({ links: [seen("impl", "working")] })).toBe(true);
    // Linked a moment ago, before the poll read it.
    expect(wait({ links: [thread("new", { snapshot: null, createdAt: "2026-11-03T11:59:30Z" })] })).toBe(true);
    expect(wait({ links: [session("s", "busy")], autoReview: false })).toBe(true);
    expect(
      wait({ task: { links: [session("s", "busy")], status: "in_progress", review: null }, autoReview: false }),
    ).toBe(true);
  });

  it("doesn't wait on a thread waiting on subagents, a monitor or the user: it may be waiting on this review", () => {
    for (const status of ["waiting", "input", "approval"] as const) {
      expect(wait({ links: [seen("impl", status)] })).toBe(false);
    }
  });

  it("doesn't wait on a working thread the poll stopped refreshing", () => {
    expect(wait({ links: [seen("impl", "working", "2026-11-03T11:45:00Z")] })).toBe(false);
    expect(wait({ links: [thread("impl", { snapshot: { status: "working" } })] })).toBe(false);
  });

  it("doesn't wait on a busy follow-up thread", () => {
    expect(wait({ links: [thread("ask", { role: "followup", snapshot: { status: "working" } })] })).toBe(false);
  });

  it("waits while an agent run on the task is active, but not on a review or a dry run", () => {
    expect(wait({ runs: [run({ automation: "fix_prs", status: "running" })] })).toBe(true);
    expect(wait({ runs: [run({ automation: "task_sessions", status: "queued" })] })).toBe(true);
    expect(wait({ runs: [run({ automation: "custom:abc", status: "running" })] })).toBe(true);
    expect(wait({ runs: [run({ automation: "start_planned", status: "running", dryRun: true })] })).toBe(false);
    expect(wait({ runs: [run({ automation: "review_prs", status: "running" })] })).toBe(false);
    expect(wait({ runs: [run({ automation: "fix_prs", status: "succeeded" })] })).toBe(false);
  });

  it("waits while a finished T3 run's thread is still working, though the poll hasn't read it yet", () => {
    const url = "t3code://threads/env/fix";
    // Linked long ago and never read, so the link alone isn't busy: the run's end is the evidence.
    const links = [{ ...thread("fix", { snapshot: null }), url }];
    expect(wait({ links })).toBe(false);
    const runs = [run({ automation: "fix_prs", runner: "t3", threadUrl: url, finishedAt: "2026-11-03T11:55:00Z" })];
    expect(wait({ links, runs })).toBe(true);
    // Once the poll reads it waiting on CI after the run ended, it no longer holds the PR.
    const waiting = [{ ...thread("fix", { snapshot: { status: "waiting" } }), url, syncedAt: "2026-11-03T11:58:00Z" }];
    expect(wait({ links: waiting, runs })).toBe(false);
  });

  it("waits for the head to settle", () => {
    expect(wait({ headSince: NOW - 30_000 })).toBe(true);
    expect(wait({ headSince: NOW - PR_SETTLE_MS })).toBe(false);
    expect(wait({ headSince: NOW - 3 * 60_000 })).toBe(false);
  });

  it("stops waiting on the agent 45 minutes after the later of the round's submission and the head move", () => {
    const links = [session("s", "busy")];
    const submitted = Date.parse(SUBMITTED);
    const late = (since: number) => ({ links, now: since + AGENT_WAIT_CEILING_MS });
    // From the submission, later than the head move.
    expect(wait({ ...late(submitted), now: submitted + AGENT_WAIT_CEILING_MS - 1 })).toBe(true);
    expect(wait(late(submitted))).toBe(false);
    // From the head move, when it came after the submission.
    const moved = submitted + 10 * 60_000;
    expect(wait({ ...late(moved), headSince: moved, now: submitted + AGENT_WAIT_CEILING_MS })).toBe(true);
    expect(wait({ ...late(moved), headSince: moved })).toBe(false);
    // Without a round, from the head move.
    expect(wait({ links, task: { links, status: "review", review: null }, now: HEAD + AGENT_WAIT_CEILING_MS })).toBe(
      false,
    );
  });

  it("still waits on the local loop past the ceiling", () => {
    const review = { ...minorsLeft, state: "pending" as const };
    expect(wait({ task: { links: [], status: "review", review }, now: NOW + 24 * 60 * 60_000 })).toBe(true);
  });
});

describe("sessions left on a machine a task has moved from (#234)", () => {
  const on = (link: TaskLink, machine: string): TaskLink =>
    link.kind === "agent_session" ? { ...link, ref: { ...link.ref, machine: { id: machine, name: machine } } } : link;

  it("counts only the agents where the task's code is when asked for one machine", () => {
    const here = session("here", "busy");
    const engine = on(session("engine", "busy"), "engine-instance");
    expect(agentAtWorkOn({ links: [here, engine] })).toBe(engine);
    expect(agentAtWorkOn({ links: [here, engine] }, Date.now(), null)).toBe(here);
    expect(agentAtWorkOn({ links: [here] }, Date.now(), "engine-instance")).toBeNull();
  });

  it("marks a started task's session left elsewhere, but not a plan's before the task starts", () => {
    const engine = on(session("engine", "idle"), "engine-instance");
    expect(leftBehind({ status: "in_progress" }, engine, null)).toBe(true);
    expect(leftBehind({ status: "in_progress" }, engine, "engine-instance")).toBe(false);
    expect(leftBehind({ status: "review" }, session("here", "idle"), "engine-instance")).toBe(true);
    expect(leftBehind({ status: "planned" }, session("here", "idle"), "engine-instance")).toBe(false);
    // A finished task's sessions only answer questions: they open where they ran.
    expect(leftBehind({ status: "done" }, engine, null)).toBe(false);
    expect(leftBehind({ status: "review", archivedAt: "2026-11-01T00:00:00Z" }, engine, null)).toBe(false);
  });
});
