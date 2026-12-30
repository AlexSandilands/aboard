import { classifyLink, type PrSnapshot, type T3ThreadSnapshot, type TaskLink } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  checkedAgoLabel,
  describeLinkInput,
  groupLinks,
  isClaudeArtifactUrl,
  mergeBlockedLine,
  orderLinks,
  previewRows,
  prReviewLine,
  threadDetails,
  threadModelsDiffer,
  threadTitle,
  unrecognisedLinkHint,
} from "./links.logic";

const base = { taskId: "t", label: null, syncedAt: null, createdAt: "" };

const thread = (id: string, snapshot: Partial<T3ThreadSnapshot> | null, createdAt = ""): TaskLink => ({
  ...base,
  id,
  createdAt,
  kind: "t3_thread",
  url: `t3code://threads/env/${id}`,
  ref: { environmentId: "env", threadId: id },
  snapshot: snapshot ? { title: id, status: "done", ...snapshot } : null,
});

const url = (id: string): TaskLink => ({ ...base, id, kind: "url", url: `https://example.com/${id}` });

const pr = (id: string): TaskLink => ({
  ...base,
  id,
  kind: "pr",
  url: `https://github.com/o/r/pull/${id}`,
  ref: null,
  snapshot: null,
});
const issue = (id: string): TaskLink => ({
  ...base,
  id,
  kind: "issue",
  url: `https://github.com/o/r/issues/${id}`,
  ref: { host: "github.com", repo: "o/r", number: 1 },
  snapshot: null,
});
const jira = (id: string): TaskLink => ({ ...base, id, kind: "ticket", url: id, ref: { system: "jira", key: id } });

const SESSION_ID = "b76a4a91-3196-48df-a421-9a32d5ac9978";
const session = (
  id: string,
  opts: { createdAt?: string; harness?: "claude-code" | "copilot-cli"; label?: string | null } = {},
): TaskLink => ({
  ...base,
  id,
  kind: "agent_session",
  url: `agent-session://${id}`,
  label: opts.label ?? null,
  createdAt: opts.createdAt ?? "",
  ref: { harness: opts.harness ?? "claude-code", sessionId: SESSION_ID, cwd: "/work/code" },
  snapshot: null,
});

const ids = (links: TaskLink[]) => links.map((link) => link.id);

describe("orderLinks", () => {
  it("puts threads needing attention first and settled/archived last", () => {
    const links = [
      thread("archived", { status: "working", archived: true }),
      thread("settled", { status: "done", settled: true }),
      thread("done", { status: "done" }),
      thread("waiting", { status: "waiting" }),
      thread("working", { status: "working" }),
      thread("input", { status: "input" }),
    ];
    expect(ids(orderLinks(links))).toEqual(["input", "working", "waiting", "done", "settled", "archived"]);
  });

  it("breaks ties by most recent activity", () => {
    const links = [
      thread("old", { lastActivityAt: "2026-01-01T00:00:00Z" }),
      thread("none", {}),
      thread("new", { lastActivityAt: "2026-01-03T00:00:00Z" }),
    ];
    expect(ids(orderLinks(links))).toEqual(["new", "old", "none"]);
  });

  it("groups threads at the first thread's position and keeps other links in order", () => {
    const links = [
      url("a"),
      thread("t1", { lastActivityAt: "2026-01-01T00:00:00Z" }),
      url("b"),
      thread("t2", { lastActivityAt: "2026-01-02T00:00:00Z" }),
      url("c"),
    ];
    expect(ids(orderLinks(links))).toEqual(["a", "t2", "t1", "b", "c"]);
  });
});

describe("threadModelsDiffer", () => {
  it("is true only when threads use different models", () => {
    expect(threadModelsDiffer([thread("a", { model: "m1" }), thread("b", { model: "m1" })])).toBe(false);
    expect(threadModelsDiffer([thread("a", { model: "m1" }), thread("b", { model: null })])).toBe(false);
    expect(threadModelsDiffer([thread("a", { model: "m1" }), thread("b", { model: "m2" })])).toBe(true);
  });
});

describe("threadTitle", () => {
  const link = (snapshot: Partial<T3ThreadSnapshot> | null, label: string | null) =>
    ({ ...thread("t1", snapshot), label }) as Extract<TaskLink, { kind: "t3_thread" }>;

  it("is the thread's own, else the label its link keeps, else none", () => {
    expect(threadTitle(link({ title: "Now" }, "Before"))).toBe("Now");
    expect(threadTitle(link(null, "Before"))).toBe("Before");
    expect(threadTitle(link({ title: " " }, null))).toBeNull();
    expect(threadTitle(link(null, null))).toBeNull();
  });
});

describe("threadDetails", () => {
  const snapshot: T3ThreadSnapshot = { title: "x", status: "done", branch: "feat/x", model: "m1" };

  it("lists branch, and model when asked", () => {
    expect(threadDetails(snapshot, { showModel: false })).toEqual(["feat/x"]);
    expect(threadDetails(snapshot, { showModel: true })).toEqual(["feat/x", "m1"]);
  });

  it("leads with Archived over Settled", () => {
    expect(threadDetails({ ...snapshot, settled: true }, { showModel: false })).toEqual(["Settled", "feat/x"]);
    expect(threadDetails({ ...snapshot, settled: true, archived: true }, { showModel: false })).toEqual([
      "Archived",
      "feat/x",
    ]);
  });
});

describe("adding a pasted T3 thread id", () => {
  const id = "bca46358-2812-4417-93f7-e151c0f96292";
  const t3 = { environmentId: "env-1", origin: "http://127.0.0.1:3773" };

  it("previews a thread when T3 is detected", () => {
    expect(describeLinkInput(classifyLink(id, { t3 }))).toEqual({ kind: "t3_thread", label: "T3 Code thread" });
    expect(describeLinkInput(classifyLink(id, { t3: { environmentId: null, origin: null } }))).toBeNull();
  });

  it("says why an id isn't recognised only when T3 isn't detected", () => {
    expect(unrecognisedLinkHint(id, { detected: false })).toContain("T3 Code isn't running");
    expect(unrecognisedLinkHint(id, { detected: true })).toContain("Not recognised");
    expect(unrecognisedLinkHint("nonsense", { detected: false })).toContain("Not recognised");
  });
});

describe("groupLinks", () => {
  it("orders the Links group PRs, issues, tickets, then URLs, each in its own order", () => {
    const links = [url("u1"), jira("J-1"), issue("i1"), pr("p1"), url("u2"), pr("p2")];
    expect(ids(groupLinks(links).links)).toEqual(["p1", "p2", "i1", "J-1", "u1", "u2"]);
  });

  it("puts mockups ahead of the other links, the newest round first", () => {
    const mockup = (id: string, label: string, createdAt: string): TaskLink => ({
      ...base,
      id,
      label,
      createdAt,
      kind: "url",
      url: `https://example.com/${id}`,
    });
    const first = mockup("m1", "Mockup", "2026-01-01T00:00:00Z");
    const second = mockup("m2", "Mockup 2", "2026-01-02T00:00:00Z");
    expect(ids(groupLinks([url("u"), first, issue("i"), second, pr("p")]).links)).toEqual(["p", "m2", "m1", "i", "u"]);
    // Those of one request have one time, and keep the order its message named them in.
    const third = mockup("m3", "Mockup 3", "2026-01-02T00:00:00Z");
    expect(ids(groupLinks([first, second, third]).links)).toEqual(["m2", "m3", "m1"]);
  });

  it("keeps threads and sessions out of the Links group", () => {
    const groups = groupLinks([pr("p"), thread("t", null), session("s", { harness: "copilot-cli" })]);
    expect(ids(groups.links)).toEqual(["p"]);
    expect(ids(groups.sessionRows)).toEqual(["t", "s"]);
  });

  it("puts threads first in attention order, then sessions newest first", () => {
    const groups = groupLinks([
      session("old", { createdAt: "2026-01-01T00:00:00Z", harness: "copilot-cli" }),
      thread("done", { status: "done" }),
      session("new", { createdAt: "2026-01-02T00:00:00Z", harness: "copilot-cli" }),
      thread("input", { status: "input" }),
    ]);
    expect(groups.sessionRows.map((row) => row.id)).toEqual(["input", "done", "new", "old"]);
  });

  it("shows Claude Code sessions as rows when the task has no thread", () => {
    const groups = groupLinks([session("a"), session("b")]);
    expect(ids(groups.sessionRows)).toEqual(["a", "b"]);
    expect(groups.folded.size).toBe(0);
  });

  it("folds Claude Code sessions into the one thread's menu, newest first", () => {
    const groups = groupLinks([
      session("old", { createdAt: "2026-01-02T00:00:00Z" }),
      thread("t", null, "2026-01-01T00:00:00Z"),
      session("new", { createdAt: "2026-01-03T00:00:00Z" }),
    ]);
    expect(ids(groups.sessionRows)).toEqual(["t"]);
    expect(ids(groups.folded.get("t") ?? [])).toEqual(["new", "old"]);
  });

  it("keeps Sail and Copilot CLI sessions as rows next to a thread", () => {
    const finished: TaskLink = {
      ...session("done"),
      snapshot: { status: "finished", inApp: false },
    } as TaskLink;
    const groups = groupLinks([
      thread("t", null),
      finished,
      session("named", { label: "Sail · Review" }),
      session("copilot", { harness: "copilot-cli" }),
      session("mine"),
    ]);
    expect(ids(groups.sessionRows).toSorted()).toEqual(["copilot", "done", "named", "t"]);
    expect(ids(groups.folded.get("t") ?? [])).toEqual(["mine"]);
  });

  it("folds each session into the newest thread linked before it when there are several", () => {
    const groups = groupLinks([
      thread("t1", null, "2026-01-01T00:00:00Z"),
      session("s1", { createdAt: "2026-01-01T00:00:01Z" }),
      thread("t2", null, "2026-01-02T00:00:00Z"),
      session("s2", { createdAt: "2026-01-02T00:00:01Z" }),
      session("s3", { createdAt: "2026-01-02T00:00:02Z" }),
    ]);
    expect(ids(groups.sessionRows)).toEqual(["t1", "t2"]);
    expect(ids(groups.folded.get("t1") ?? [])).toEqual(["s1"]);
    expect(ids(groups.folded.get("t2") ?? [])).toEqual(["s3", "s2"]);
  });

  it("files a session linked after a later thread under that thread, even if it belongs to an older one", () => {
    // Attribution is a heuristic on link time: nothing says which thread a session came from.
    const groups = groupLinks([
      thread("t1", null, "2026-01-01T00:00:00Z"),
      session("s1", { createdAt: "2026-01-01T00:00:01Z" }),
      thread("t2", null, "2026-01-02T00:00:00Z"),
      session("resumed-t1", { createdAt: "2026-01-03T00:00:00Z" }),
    ]);
    expect(ids(groups.folded.get("t1") ?? [])).toEqual(["s1"]);
    expect(ids(groups.folded.get("t2") ?? [])).toEqual(["resumed-t1"]);
  });

  it("folds a session linked at the same moment as its thread", () => {
    const at = "2026-01-01T00:00:00Z";
    const groups = groupLinks([thread("t", null, at), session("s", { createdAt: at })]);
    expect(ids(groups.sessionRows)).toEqual(["t"]);
    expect(ids(groups.folded.get("t") ?? [])).toEqual(["s"]);
  });

  it("folds a session linked before every thread into the oldest one", () => {
    const groups = groupLinks([
      session("early", { createdAt: "2026-01-01T00:00:00Z" }),
      thread("t1", null, "2026-01-02T00:00:00Z"),
      thread("t2", null, "2026-01-03T00:00:00Z"),
    ]);
    expect(ids(groups.sessionRows)).toEqual(["t1", "t2"]);
    expect(ids(groups.folded.get("t1") ?? [])).toEqual(["early"]);
  });
});

describe("previewRows", () => {
  const rows = ["a", "b", "c", "d", "e"];

  it("shows the first three and counts the rest", () => {
    expect(previewRows(rows, false)).toEqual({ shown: ["a", "b", "c"], hidden: 2 });
  });

  it("shows everything once expanded", () => {
    expect(previewRows(rows, true)).toEqual({ shown: rows, hidden: 0 });
  });
});

describe("checkedAgoLabel", () => {
  const now = Date.parse("2026-10-18T12:00:00Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it("says how long ago a PR was last read", () => {
    expect(checkedAgoLabel(ago(2_000), now)).toBe("checked just now");
    expect(checkedAgoLabel(ago(23_000), now)).toBe("checked 23s ago");
    expect(checkedAgoLabel(ago(5 * 60_000), now)).toBe("checked 5m ago");
    expect(checkedAgoLabel(ago(3 * 3600_000), now)).toBe("checked 3h ago");
    expect(checkedAgoLabel(ago(2 * 86400_000), now)).toBe("checked 2d ago");
  });

  it("says nothing for a link never read, and never goes negative", () => {
    expect(checkedAgoLabel(null, now)).toBeNull();
    expect(checkedAgoLabel("not a date", now)).toBeNull();
    expect(checkedAgoLabel(ago(-10_000), now)).toBe("checked just now");
  });
});

describe("prReviewLine", () => {
  const snapshot = (over: Partial<PrSnapshot>): PrSnapshot => ({
    state: "open",
    title: "Add the thing",
    checks: "passing",
    reviewDecision: "review_required",
    mergeable: "mergeable",
    headRef: "feat/thing",
    updatedAt: null,
    reviewThreads: [],
    ...over,
  });
  const reviewThread = (id: string, lastAuthor: string, ownLast = false) => ({
    id,
    canResolve: true,
    lastCommentId: 1,
    ownLast,
    lastReviewId: null,
    lastAuthor,
  });

  it("says what the review is waiting on, or how it ended", () => {
    expect(prReviewLine(snapshot({}))).toBe("Needs approval");
    expect(
      prReviewLine(snapshot({ reviewThreads: [reviewThread("T1", "coderabbitai"), reviewThread("T2", "me", true)] })),
    ).toBe(
      "Needs approval · 2 unresolved review threads (@coderabbitai) may be holding it back: 1 waiting on a reply, 1 answered and waiting on the reviewer",
    );
    expect(prReviewLine(snapshot({ reviewDecision: "changes_requested" }))).toBe("Changes requested");
    expect(prReviewLine(snapshot({ reviewDecision: "approved" }))).toBe("Approved");
    expect(prReviewLine(snapshot({ state: "draft" }))).toBe("Needs approval");
  });

  it("is nothing for a merged or closed PR, or one with no review decision", () => {
    expect(prReviewLine(snapshot({ state: "merged", reviewDecision: "approved" }))).toBeNull();
    expect(prReviewLine(snapshot({ state: "closed" }))).toBeNull();
    expect(prReviewLine(snapshot({ reviewDecision: null }))).toBeNull();
    expect(prReviewLine(null)).toBeNull();
  });
});

describe("mergeBlockedLine", () => {
  const snapshot = (over: Partial<PrSnapshot>): PrSnapshot => ({
    state: "open",
    title: "Add the thing",
    checks: "passing",
    mergeState: "blocked",
    reviewDecision: null,
    mergeable: "mergeable",
    headRef: "feat/thing",
    updatedAt: null,
    ...over,
  });

  it("says GitHub holds back an open PR whose checks passed, with its unresolved threads", () => {
    expect(mergeBlockedLine(snapshot({}))).toBe("GitHub is blocking the merge");
    expect(mergeBlockedLine(snapshot({ reviewDecision: "approved", unresolvedThreads: 1 }))).toBe(
      "GitHub is blocking the merge: 1 unresolved review thread",
    );
    expect(mergeBlockedLine(snapshot({ unresolvedThreads: 2 }))).toBe(
      "GitHub is blocking the merge: 2 unresolved review threads",
    );
  });

  it("is nothing when the checks or the review line say why, or nothing is blocked", () => {
    for (const over of [
      { checks: "pending" },
      { checks: "failing" },
      { reviewDecision: "review_required" },
      { reviewDecision: "changes_requested" },
      { mergeState: "clean" },
      { mergeState: undefined },
      { state: "merged" },
      { state: "draft" },
    ] as const) {
      expect(mergeBlockedLine(snapshot(over))).toBeNull();
    }
    expect(mergeBlockedLine(null)).toBeNull();
  });
});

describe("isClaudeArtifactUrl", () => {
  it("accepts both artifact URL forms", () => {
    expect(isClaudeArtifactUrl("https://claude.ai/artifact/abc123")).toBe(true);
    expect(isClaudeArtifactUrl("https://claude.ai/code/artifact/5f2a6c1e-0000-4000-8000-000000000000")).toBe(true);
    expect(isClaudeArtifactUrl("https://claude.ai/public/artifacts/5f2a6c1e-0000-4000-8000-000000000000")).toBe(true);
    expect(isClaudeArtifactUrl("https://www.claude.ai/artifact/abc/")).toBe(true);
    expect(isClaudeArtifactUrl("https://claude.ai/artifact/abc?x=1#top")).toBe(true);
  });

  it("rejects look-alikes", () => {
    expect(isClaudeArtifactUrl("https://claude.ai/chat/abc")).toBe(false);
    expect(isClaudeArtifactUrl("https://claude.ai/artifact/")).toBe(false);
    expect(isClaudeArtifactUrl("https://claude.ai/artifact/abc/extra")).toBe(false);
    expect(isClaudeArtifactUrl("https://claude.ai/public/artifacts/")).toBe(false);
    expect(isClaudeArtifactUrl("https://evilclaude.ai/artifact/abc")).toBe(false);
    expect(isClaudeArtifactUrl("https://claude.ai.evil.com/artifact/abc")).toBe(false);
    expect(isClaudeArtifactUrl("http://claude.ai/artifact/abc")).toBe(false);
    expect(isClaudeArtifactUrl("not a url")).toBe(false);
  });

  it("previews an artifact URL as a Claude artifact, other URLs by host", () => {
    expect(describeLinkInput(classifyLink("https://claude.ai/artifact/abc"))).toEqual({
      kind: "url",
      label: "Claude artifact",
    });
    expect(describeLinkInput(classifyLink("https://example.com/x"))).toEqual({
      kind: "url",
      label: "Link to example.com",
    });
  });
});
