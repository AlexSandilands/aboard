import { prReviewHeader, reviewMarker } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { RepoPr } from "../../integrations/git/gitHost.ts";
import { approvalGate, assessRepoPr, otherPrsSettings, type Assessment } from "./repoPrAssess.ts";
import { settleDecision } from "./repoPrs.ts";

const ME = "owner";
const AUTHOR = "alice";
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const NOW = new Date("2026-11-07T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const settings = otherPrsSettings({
  otherAuthors: "Alice, @bob",
  otherApprove: true,
  otherSensitivePaths: ".github/, *.lock, CODEOWNERS",
  otherQuietMinutes: 10,
  otherWaitMinutes: 60,
  otherMaxRounds: 3,
});

let nextId = 1;
const id = () => nextId++;

/** A PR as GitHub has it, quiet for an hour, checks green, closing #5, never reviewed. */
function pr(over: Partial<RepoPr> = {}): RepoPr {
  return {
    number: 42,
    url: "https://github.com/acme/app/pull/42",
    title: "Add the thing",
    author: AUTHOR,
    draft: false,
    state: "open",
    headOid: A,
    headRef: "feat/thing",
    baseRef: "main",
    isCrossRepository: false,
    viewer: ME,
    closingIssues: [5],
    referencingIssues: [],
    files: { total: 1, paths: ["src/thing.ts"] },
    commits: [{ oid: A, committedDate: ago(120), parents: 1 }],
    checks: { pending: [], failing: [], missing: [], latestAt: ago(60) },
    latestReviews: [],
    reviews: [],
    comments: [],
    threads: [],
    dismissals: [],
    ...over,
  };
}

const review = (
  attrs: Record<string, string | number>,
  at: string,
  over: Partial<RepoPr["reviews"][number]> = {},
): RepoPr["reviews"][number] => ({
  id: id(),
  author: ME,
  state: attrs.verdict === "approve" ? "APPROVED" : "CHANGES_REQUESTED",
  body: `${prReviewHeader()}\n\nFine.\n\n${reviewMarker(attrs)}`,
  submittedAt: at,
  commitOid: String(attrs.head),
  ...over,
});

const comment = (body: string, at: string, over: Partial<RepoPr["comments"][number]> = {}) => {
  const n = id();
  return {
    id: n,
    nodeId: `IC_${n}`,
    url: `https://github.com/acme/app/pull/42#issuecomment-${n}`,
    author: ME,
    body,
    createdAt: at,
    editedAt: null,
    ...over,
  };
};

const handoff = (head: string, reason: string, at: string, extra: Record<string, string | number> = {}) =>
  comment(`${prReviewHeader()}\n\nHanded over.\n\n${reviewMarker({ event: "escalated", head, reason, ...extra })}`, at);

const never = () => Promise.reject(new Error("not asked"));
const assess = (p: RepoPr, unchanged: (base: string) => Promise<boolean> = never) =>
  assessRepoPr(p, settings, NOW, unchanged);
const plan = (a: Assessment) => {
  if (a.kind !== "review") throw new Error(`skipped: ${a.why}`);
  return a.plan;
};

describe("other people's PRs: which to review", () => {
  it("matches authors without case or @, and skips anyone else, drafts and closed PRs", async () => {
    expect((await assess(pr({ author: "bob" }))).kind).toBe("review");
    expect(await assess(pr({ author: "mallory" }))).toMatchObject({ kind: "skip" });
    expect(await assess(pr({ author: ME }))).toMatchObject({ kind: "skip" });
    expect(await assess(pr({ draft: true }))).toMatchObject({ kind: "skip" });
    expect(await assess(pr({ state: "merged" }))).toMatchObject({ kind: "skip" });
  });

  it("leaves a PR a person approved or asked changes on, the user by hand included", async () => {
    for (const author of ["carol", ME]) {
      const a = await assess(pr({ latestReviews: [{ author, state: "APPROVED", body: "LGTM" }] }));
      expect(a).toMatchObject({ kind: "skip", code: "person_reviewed" });
    }
    // Sail's own approval isn't a person's.
    const own = await assess(
      pr({ latestReviews: [{ author: ME, state: "COMMENTED", body: reviewMarker({ head: B, verdict: "changes" }) }] }),
    );
    expect(own.kind).toBe("review");
  });
});

describe("other people's PRs: the mode", () => {
  it("skips a head it already approved or handed over, and a requested-changes head until the author replies", async () => {
    expect(await assess(pr({ reviews: [review({ head: A, verdict: "approve", counted: 1 }, ago(50))] }))).toMatchObject(
      {
        why: "already reviewed at this commit",
      },
    );
    expect(await assess(pr({ comments: [handoff(A, "departure", ago(50))] }))).toMatchObject({
      why: "already reviewed at this commit",
    });
    expect(await assess(pr({ reviews: [review({ head: A, verdict: "changes", counted: 1 }, ago(50))] }))).toMatchObject(
      {
        why: "waiting for the author",
      },
    );
  });

  it("hands over once the rounds are used up and changes are still asked for, rather than reviewing on", async () => {
    const reviews = [1, 2, 3].map((round) =>
      review({ head: [B, C, B][round - 1]!, verdict: "changes", counted: 1, round }, ago(400 - round * 50)),
    );
    const last = plan(await assess(pr({ reviews })));
    expect(last).toMatchObject({ mode: "cap_reached", roundsUsed: 3, round: 4 });
    const issue = { severity: "major" as const, title: "Races", body: "x", fyi: false };
    expect(
      settleDecision(
        { decision: "request_changes", summary: "x", issues: [issue] },
        { plan: last },
        {
          approve: true,
        },
      ),
    ).toMatchObject({ outcome: "escalated", reason: "cap" });
  });
});

describe("other people's PRs: stop and resume", () => {
  it("stops on the user's /sail stop, and starts afresh on a later resume", async () => {
    const stop = comment("/sail stop", ago(200));
    expect(await assess(pr({ comments: [stop] }))).toMatchObject({ kind: "skip", code: "stopped" });
    // Someone else's command doesn't count.
    expect((await assess(pr({ comments: [comment("/sail stop", ago(200), { author: AUTHOR })] }))).kind).toBe("review");
    const resume = comment("/Sail resume please", ago(100));
    const before = handoff(A, "departure", ago(150), { round: 2, counted: 1 });
    const p = plan(await assess(pr({ comments: [stop, before, resume] })));
    expect(p).toMatchObject({ mode: "full", roundsUsed: 0, resumeId: resume.id, resumed: true, lastHandoff: null });
  });
});

describe("other people's PRs: the approval gate", () => {
  it("names every reason", () => {
    const gate = approvalGate(
      pr({
        closingIssues: [],
        checks: { pending: ["e2e"], failing: ["test"], missing: ["lint"], latestAt: ago(60) },
        files: { total: 150, paths: [".github/workflows/ci.yml", "web/yarn.lock", "src/a.ts", "docs/CODEOWNERS"] },
      }),
      settings,
    );
    expect(gate).toEqual([
      "no linked issue (Closes #n)",
      "required checks still running: e2e",
      "required checks not green: test",
      "required checks haven't reported: lint",
      "too many files to check the sensitive paths",
      "touches sensitive paths: .github/workflows/ci.yml, docs/CODEOWNERS, web/yarn.lock",
    ]);
  });
});
