import { GITHUB_HOST, PrMergeState, prReviewHeader, type PrRef, type PrSnapshot } from "@repo/contracts";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import { defaultRunGh, type RunGh } from "./gh.ts";
import {
  branchNameProblem,
  isTransientHostError,
  StaleBaseError,
  StaleReviewError,
  toAppError,
  type GitHost,
  type PrBase,
  type HostBranch,
  type MergeTarget,
  type PostedReview,
  type ReviewComment,
} from "./gitHost.ts";
import { createGithubApi, GithubApiError, type GithubApi, type GraphqlError } from "./githubApi.ts";
import { createGithubCi } from "./githubCi.ts";
import { hasNoCi, noCiQuery } from "./githubNoCi.ts";
import { createGhLogins, type GithubLogin } from "./githubLogins.ts";
import { createGithubReads } from "./githubReads.ts";
import { createGithubRepoPrs } from "./githubRepoPrs.ts";
import {
  createGithubRequiredChecks,
  mayMissRequired,
  withMissingRequired,
  type RequiredCheck,
} from "./githubRequiredChecks.ts";
import {
  allowedMergeMethods,
  GraphqlPr,
  GraphqlRepo,
  mapPrSnapshot,
  mapReviewThreadDetails,
  pollQuery,
  reportedChecks,
  THREAD_STATE_QUERY,
  ThreadState,
} from "./githubSnapshot.ts";
import type { GithubApiKind } from "./githubRateLimits.ts";
import { createGhStatus, GH_STATUS_INTERVAL_MS, type GhStatus } from "./githubStatus.ts";
import { createSharedTimers, type SharedTimers } from "../sharing.ts";
import type { FetchFn } from "../t3/t3.ts";
import { squashCommitMessage, type CommitMessage } from "./squashMessage.ts";
import { messageOf, type Logger } from "../util.ts";

// GitHub's GitHost: GraphQL and REST with the login in use (githubLogins.ts), which is the token gh holds for each host
// (ADR 0006) or the server's app (ADR 0034). The board's own rules (which PRs to poll, when, the merge guards) are
// host-neutral and live in prPoller.ts and prMerge.ts.

// ── Queries and mutations ────────────────────────────────────────────────

const ACTION_STATE_QUERY = `query PullRequestActionState($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id headRefOid baseRefName isMergeQueueEnabled mergeStateStatus
      timelineItems(last: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
        nodes { ... on BaseRefChangedEvent { createdAt } ... on AutomaticBaseChangeSucceededEvent { createdAt } }
      }
    }
  }
}`;
const ActionState = z.object({
  repository: z.object({
    pullRequest: z.object({
      id: z.string(),
      headRefOid: z.string(),
      baseRefName: z.string().nullish(),
      isMergeQueueEnabled: z.boolean().nullish(),
      mergeStateStatus: z.string().nullish(),
      /** The last change of the PR's base, by a person or by GitHub as the branch it was stacked on merged. */
      timelineItems: z
        .object({ nodes: z.array(z.object({ createdAt: z.string().nullish() }).nullable()).nullish() })
        .nullish(),
    }),
  }),
});

/** Compared by the change's own time, never with this computer's clock: a review often starts seconds after a change. */
const baseOf = (pr: z.infer<typeof ActionState>["repository"]["pullRequest"]): PrBase => ({
  ref: pr.baseRefName ?? null,
  changedAt: pr.timelineItems?.nodes?.at(-1)?.createdAt ?? null,
});

const RESOLVE_THREAD_MUTATION = `mutation ResolveReviewThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

const MERGE_MUTATION = `mutation MergePullRequest($input: MergePullRequestInput!) {
  mergePullRequest(input: $input) { clientMutationId }
}`;
const ENABLE_AUTO_MERGE_MUTATION = `mutation EnableAutoMerge($input: EnablePullRequestAutoMergeInput!) {
  enablePullRequestAutoMerge(input: $input) { clientMutationId }
}`;
const DISABLE_AUTO_MERGE_MUTATION = `mutation DisableAutoMerge($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { clientMutationId }
}`;

const POST_REVIEW_MUTATION = `mutation PostPullRequestReview($input: AddPullRequestReviewInput!) {
  addPullRequestReview(input: $input) { pullRequestReview { databaseId url } }
}`;
const PostedReviewData = z.object({
  addPullRequestReview: z.object({
    pullRequestReview: z.object({ databaseId: z.number().nullish(), url: z.string() }),
  }),
});

/** The signed-in account's own submitted reviews on a PR, newest last, to tell whether a post that errored landed. */
const VIEWER_REVIEWS_QUERY = `query PullRequestViewerReviews($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviews(last: 30) { nodes { databaseId url state submittedAt viewerDidAuthor body commit { oid } } }
    }
  }
}`;
const ViewerReviews = z.object({
  repository: z.object({
    pullRequest: z.object({
      reviews: z.object({
        nodes: z.array(
          z
            .object({
              databaseId: z.number().nullish(),
              url: z.string(),
              state: z.string(),
              submittedAt: z.string().nullish(),
              viewerDidAuthor: z.boolean().nullish(),
              body: z.string().nullish(),
              commit: z.object({ oid: z.string() }).nullish(),
            })
            .nullable(),
        ),
      }),
    }),
  }),
});

/** The most commits a squash's message is written from: one page, which GitHub's GraphQL API caps at 100. */
const SQUASH_COMMITS = 100;
const MERGE_TARGET_QUERY = `query PullRequestMergeTarget($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
    defaultBranchRef { name }
    pullRequest(number: $number) {
      id state headRefOid baseRefName baseRef { name } mergeStateStatus title number
      commits(last: ${SQUASH_COMMITS}) {
        totalCount
        nodes { commit { message parents { totalCount } } }
      }
    }
  }
}`;
const MergeTargetData = z.object({
  repository: z.object({
    mergeCommitAllowed: z.boolean().nullish(),
    squashMergeAllowed: z.boolean().nullish(),
    rebaseMergeAllowed: z.boolean().nullish(),
    defaultBranchRef: z.object({ name: z.string() }).nullish(),
    pullRequest: z.object({
      id: z.string(),
      state: z.string(),
      headRefOid: z.string(),
      baseRefName: z.string(),
      // Null once the branch was deleted.
      baseRef: z.object({ name: z.string() }).nullable(),
      mergeStateStatus: z.string().nullish(),
      title: z.string(),
      number: z.number(),
      commits: z.object({
        totalCount: z.number(),
        nodes: z.array(
          z
            .object({
              commit: z.object({
                message: z.string(),
                parents: z.object({ totalCount: z.number() }),
              }),
            })
            .nullable(),
        ),
      }),
    }),
  }),
});
type MergeTargetPr = z.infer<typeof MergeTargetData>["repository"]["pullRequest"];

/**
 * The message a squash of the PR writes, from the commits the merge read gave. It splits each commit's full `message`
 * itself: GitHub's `messageHeadline` cuts a long subject with "…" and moves the rest to `messageBody`.
 */
const squashMessageOf = (pr: MergeTargetPr): CommitMessage => {
  const commits = pr.commits.nodes.flatMap((node) => {
    if (!node) return [];
    const message = node.commit.message.replace(/\r\n/g, "\n");
    const newline = message.indexOf("\n");
    return [
      {
        headline: newline === -1 ? message : message.slice(0, newline),
        // The blank line after the subject isn't part of the body.
        body: newline === -1 ? "" : message.slice(newline + 1).replace(/^\s*\n/, ""),
        isMerge: node.commit.parents.totalCount > 1,
      },
    ];
  });
  return squashCommitMessage({
    title: pr.title,
    number: pr.number,
    commits,
    complete: commits.length >= pr.commits.totalCount,
  });
};

/** GitHub's fields for a merge's own commit message, sent only on a squash: a merge commit or rebase keeps its own. */
const messageFields = (method: string, message: CommitMessage | undefined) =>
  method === "SQUASH" && message ? { commitHeadline: message.headline, commitBody: message.body } : {};

const EPIC_PR_QUERY = `query EpicPullRequest($owner: String!, $name: String!, $head: String!) {
  repository(owner: $owner, name: $name) {
    id
    defaultBranchRef { name }
    pullRequests(headRefName: $head, states: [OPEN], first: 20) { nodes { number url baseRefName isCrossRepository } }
  }
}`;
const EpicPrData = z.object({
  repository: z.object({
    id: z.string(),
    defaultBranchRef: z.object({ name: z.string() }).nullish(),
    pullRequests: z.object({
      nodes: z.array(
        z
          .object({
            number: z.number(),
            url: z.string(),
            baseRefName: z.string(),
            isCrossRepository: z.boolean().nullish(),
          })
          .nullable(),
      ),
    }),
  }),
});
/** The open PR of the repository's own branch into `base`: a fork's branch can have the same name. */
const ownPrInto = (repository: z.infer<typeof EpicPrData>["repository"], base: string | undefined) =>
  repository.pullRequests.nodes.find((pr) => pr && !pr.isCrossRepository && pr.baseRefName === base) ?? null;
const BRANCH_MERGES_QUERY = `query BranchMerges($owner: String!, $name: String!, $head: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequests(headRefName: $head, states: [MERGED], first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes { url baseRefName isCrossRepository mergedAt }
    }
  }
}`;
const BranchMerges = z.object({
  repository: z.object({
    defaultBranchRef: z.object({ name: z.string() }).nullish(),
    pullRequests: z.object({
      nodes: z.array(
        z
          .object({
            url: z.string(),
            baseRefName: z.string(),
            isCrossRepository: z.boolean().nullish(),
            mergedAt: z.string().nullish(),
          })
          .nullable(),
      ),
    }),
  }),
});
const CREATE_PR_MUTATION = `mutation CreatePullRequest($input: CreatePullRequestInput!) {
  createPullRequest(input: $input) { pullRequest { number url } }
}`;
const CreatedPr = z.object({
  createPullRequest: z.object({ pullRequest: z.object({ number: z.number(), url: z.string() }) }),
});
// An epic's integration branch, made through the API where there is no checkout (a cloud server).
const EPIC_BRANCH_QUERY = `query EpicBranch($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    id
    defaultBranchRef { name target { oid } }
    ref(qualifiedName: $ref) { name }
  }
}`;
const EpicBranchData = z.object({
  repository: z.object({
    id: z.string(),
    // Null in an empty repository, which has no commit to start from.
    defaultBranchRef: z.object({ name: z.string(), target: z.object({ oid: z.string() }).nullish() }).nullish(),
    ref: z.object({ name: z.string() }).nullish(),
  }),
});
// The picker's list, and whether a branch somebody named is there.
const LIST_BRANCHES_LIMIT = 50;
const BRANCHES_QUERY = `query Branches($owner: String!, $name: String!, $query: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    refs(
      refPrefix: "refs/heads/", query: $query, first: ${LIST_BRANCHES_LIMIT},
      orderBy: { field: TAG_COMMIT_DATE, direction: DESC }
    ) {
      pageInfo { hasNextPage }
      nodes { name }
    }
  }
}`;
const BranchesData = z.object({
  repository: z.object({
    defaultBranchRef: z.object({ name: z.string() }).nullish(),
    refs: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean() }),
      nodes: z.array(z.object({ name: z.string() }).nullable()),
    }),
  }),
});
const CREATE_REF_MUTATION = `mutation CreateRef($input: CreateRefInput!) {
  createRef(input: $input) { ref { name } }
}`;
const PR_ID_QUERY = `query PullRequestId($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;
const PrId = z.object({ repository: z.object({ pullRequest: z.object({ id: z.string() }) }) });
const UPDATE_PR_BODY_MUTATION = `mutation UpdatePullRequestBody($input: UpdatePullRequestInput!) {
  updatePullRequest(input: $input) { clientMutationId }
}`;

// ── Reviews ──────────────────────────────────────────────────────────────

/** How far GitHub's clock may differ from ours when a landed review is told by its time. */
const CLOCK_SKEW_MS = 2 * 60_000;

/** GitHub refuses a review body past 65536 characters. */
const MAX_REVIEW_BODY = 60_000;

const clipBody = (text: string): string =>
  text.length > MAX_REVIEW_BODY ? `${text.slice(0, MAX_REVIEW_BODY)}\n\n_…cut off_` : text;

/** The body, with comments that can't be placed on the diff added under it, cut to what GitHub takes. */
/** The caller's `beforePost` said not to post: its own error, passed back as it was. */
class CallerRefusal extends Error {
  constructor(override readonly cause: unknown) {
    super("The caller refused the post", { cause });
  }
}

/** The caller's check, its refusal marked so no error handling on the way out takes it for the host's. */
const refusable = (check: (() => void) | undefined): (() => void) | undefined =>
  check &&
  (() => {
    try {
      check();
    } catch (refusal) {
      throw new CallerRefusal(refusal);
    }
  });

export function foldReviewComments(body: string, comments: readonly ReviewComment[]): string {
  if (comments.length === 0) return clipBody(body);
  const items = comments.map((c) => `**\`${c.path}:${c.line}\`**\n\n${c.body}`);
  return clipBody(`${body}\n\n### Inline comments\n\n${items.join("\n\n")}`);
}

const REVIEW_EVENTS = { comment: "COMMENT", approve: "APPROVE", request_changes: "REQUEST_CHANGES" } as const;

// ── Merges ───────────────────────────────────────────────────────────────

/** GitHub refusing a merge method the repository's settings or a ruleset don't allow. */
const METHOD_NOT_ALLOWED =
  /\b(?:not|n't|never) (?:allowed|permitted)\b|\bnot enabled\b|\bmust not contain merge commits\b|\blinear history\b/i;

/** States in which GitHub merges at once rather than waiting, as `gh pr merge --auto` treats them. */
const IMMEDIATELY_MERGEABLE = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

const asMergeState = (value: string | null | undefined): MergeTarget["mergeState"] => {
  const parsed = PrMergeState.safeParse(value?.toLowerCase());
  return parsed.success ? parsed.data : value ? "unknown" : undefined;
};

// ── Issues ───────────────────────────────────────────────────────────────

const SubIssueJson = z.object({ html_url: z.string() }).loose();
const MilestoneJson = z
  .object({
    number: z.number(),
    html_url: z.string(),
    title: z.string(),
    description: z.string().nullable().optional(),
    state: z.string(),
  })
  .loose();
/** `owner/repo` with each part encoded for a REST path. */
const encodedRepo = (repo: string): string =>
  repo
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
/** The issues list holds pull requests too, marked by `pull_request`. */
const MilestoneIssueJson = z.object({ html_url: z.string(), pull_request: z.unknown().optional() }).loose();

// ── Hints ────────────────────────────────────────────────────────────────

/** gh's `--hostname` for a host other than github.com, which gh assumes. */
export const ghHostFlag = (host: string) => (host.toLowerCase() === "github.com" ? "" : ` --hostname ${host}`);

/** The commands an agent fixing the PR runs: gh takes the PR's URL for any repository and host. */
export function githubAgentHints(pr: { host: string; repo: string; number: number }) {
  const url = `https://${pr.host}/${pr.repo}/pull/${pr.number}`;
  const api = `repos/${pr.repo}/pulls/${pr.number}`;
  const flag = ghHostFlag(pr.host);
  return {
    checks: `gh pr checks ${url}`,
    runLog: "gh run view <run id> --log-failed",
    baseBranch: `gh pr view ${url} --json baseRefName`,
    conversation: `gh pr view ${url} --comments`,
    inlineComments: `gh api ${api}/comments${flag}`,
    review: (id: number) => `gh api ${api}/reviews/${id}${flag}`,
    reviewComments: (id: number) => `gh api ${api}/reviews/${id}/comments${flag}`,
    comment: `gh api repos/${pr.repo}/pulls/comments/<comment id>${flag}`,
    conversationComment: `gh api repos/${pr.repo}/issues/comments/<comment id>${flag}`,
    reply: (file: string) => `gh api ${api}/comments/<comment id>/replies -F body=@${file}${flag}`,
    prComment: (file: string) => `gh pr comment ${url} --body-file ${file}`,
  };
}

// ── The host ─────────────────────────────────────────────────────────────

const GITHUB = "github.com";

/** The API whose limit each of `gh api rate_limit`'s resources is. */
const GH_RESOURCE_KIND: Partial<Record<string, GithubApiKind>> = { core: "rest", graphql: "graphql" };

/**
 * `login`: the one in use now, asked at each call (githubLogins.ts); a machine's `gh` alone unless set. `ghStatus` and
 * `timers`: shared with the machine's other stores, on a runner; this one's own unless set.
 */
export function createGithubHost(
  deps: {
    runGh?: RunGh;
    fetch?: FetchFn;
    log?: Logger;
    login?: () => GithubLogin;
    ghStatus?: GhStatus;
    timers?: SharedTimers;
  } = {},
): GitHost {
  const ghOnly = (): (() => GithubLogin) => {
    const runGh = deps.runGh ?? defaultRunGh;
    return createGhLogins({
      runGh,
      status: deps.ghStatus ?? createGhStatus(runGh),
      ...(deps.log ? { log: deps.log } : {}),
    });
  };
  const login = deps.login ?? ghOnly();
  const api: GithubApi = createGithubApi({ login, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const requiredChecks = createGithubRequiredChecks(api);
  const repoPrs = createGithubRepoPrs(api, requiredChecks);
  const ownAccounts = async (host: string): Promise<string[]> => {
    const { status, ownLogins } = login();
    await status.ensure();
    const signedIn = status.signedInHosts().flatMap((a) => (a.host === host.toLowerCase() && a.login ? [a.login] : []));
    return [...new Set([...signedIn, ...ownLogins().users].map((l) => l.toLowerCase()))];
  };
  const reads = createGithubReads(api, ownAccounts);
  const ci = createGithubCi(api);
  const timers = deps.timers ?? createSharedTimers();
  let leaveTimer: (() => void) | null = null;

  const claims = (host: string): boolean => {
    const h = host.toLowerCase();
    return (
      GITHUB_HOST.claimsHost(h) ||
      login()
        .status.signedInHosts()
        .some((s) => s.host === h)
    );
  };
  const polls = (host: string): boolean => claims(host) && login().status.signedInTo(host);

  const requireSignedIn = async (host: string): Promise<void> => {
    const { status, unavailable, notSignedIn } = login();
    const cached = status.current();
    const current = await status.ensure();
    if (!current.available) throw new AppError("VALIDATION", unavailable(current));
    // A cached status can be up to GH_STATUS_INTERVAL_MS old, and one bad check (the network still down after a resume
    // from sleep, say) would refuse every action until the next. Ask gh again before telling the user to sign in,
    // unless ensure() just did.
    if (!polls(host) && claims(host) && current === cached) await status.check();
    if (!polls(host)) {
      throw new AppError("VALIDATION", notSignedIn(host));
    }
    seedRateLimit(host);
  };

  /**
   * Hands a used-up limit gh's status reports to the API's own bookkeeping, so only the requests that spend that
   * limit are refused (GraphQL has its own and still answers when REST `core` has run out). Other resources (search,
   * say) aren't spent by the board.
   */
  const seedRateLimit = (host: string): void => {
    const { status, rateLimits } = login();
    const limit = status.rateLimit(host);
    const kind = limit ? GH_RESOURCE_KIND[limit.resource] : undefined;
    if (limit && kind) rateLimits.refused(host, kind, limit.resetAt);
  };

  /** Runs `fn`, turning anything but an AppError into one with the failure's message (and the rate limit, if one). */
  const asAppError = async <T>(fn: () => Promise<T>, prefix = ""): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      // The caller's own refusal, passed back as it was.
      if (error instanceof CallerRefusal) throw error.cause;
      throw toAppError(error, prefix);
    }
  };

  /**
   * One PR as the poll read it, with `checks` pending while a check its base branch requires hasn't reported
   * (githubRequiredChecks.ts). The branch's rules are read only for a PR that would be passing while GitHub says it is
   * blocked, or can't say yet, and not while the allowance runs low. Then, and when they can't be read, their last good
   * answer stands in. A failure never costs the poll its snapshot.
   */
  const snapshotFrom = async (host: string, repo: string, pr: GraphqlPr, repository: GraphqlRepo) => {
    const snapshot = mapPrSnapshot(pr, repository, login().ownLogins());
    if (!mayMissRequired(snapshot)) return snapshot;
    const reported = reportedChecks(pr);
    let required: RequiredCheck[] | null = null;
    if (reported && snapshot.baseRef) {
      const branch = snapshot.baseRef;
      const last = () => requiredChecks.last(host, repo, branch);
      required = login().rateLimits.low(host, "rest") ? last() : await requiredChecks(host, repo, branch).catch(last);
    }
    return withMissingRequired(snapshot, reported, required);
  };

  /**
   * The snapshots with `noCi` set on the open PRs without checks whose repository has no CI (githubNoCi.ts). One more
   * request per batch, and only when there is such a PR. It decides only how long the merge gate waits, so a failure
   * leaves `noCi` unset and never the poll without its snapshots, and it isn't asked while the allowance runs low.
   * Nothing is kept between reads: the gate counts on evidence read after its wait.
   */
  const withNoCi = async <T extends PrSnapshot | { error: string }>(
    host: string,
    repo: string,
    numbers: readonly number[],
    results: readonly T[],
  ): Promise<T[]> => {
    const asked = results.flatMap((r, i) =>
      "state" in r && r.state === "open" && r.checks === "none"
        ? [{ index: i, number: numbers[i]!, headOid: r.headOid }]
        : [],
    );
    if (asked.length === 0 || login().rateLimits.low(host, "graphql")) return [...results];
    const [owner, name] = splitRepo(repo);
    const { query, variables } = noCiQuery(asked.map((a) => a.number));
    let answer: Awaited<ReturnType<GithubApi["graphqlBatch"]>>;
    try {
      answer = await api.graphqlBatch({ host, repo }, query, { owner, name, ...variables });
    } catch {
      return [...results];
    }
    const noCi = new Set(asked.filter((a, i) => hasNoCi(answer, `pr${i}`, a)).map((a) => a.index));
    return results.map((r, i) => (noCi.has(i) ? { ...r, noCi: true as const } : r));
  };

  /**
   * With an app's login, whether the server may merge comes from what the app was granted on the repository, not from
   * `viewerPermission`, which GitHub may leave empty for an app (ADR 0034).
   */
  const withCanMerge = async <T extends PrSnapshot | { error: string }>(repo: string, results: T[]): Promise<T[]> => {
    const { canMerge } = login();
    if (!canMerge || !results.some((r) => "state" in r)) return results;
    const can = (await canMerge(repo)) ?? false;
    return results.map((r) => ("state" in r ? { ...r, canMerge: can } : r));
  };

  const readSnapshot = async (ref: PrRef): Promise<PrSnapshot> => {
    const [owner, name] = splitRepo(ref.repo);
    const { query, variables } = pollQuery([ref.number]);
    const data = await api.graphql(ref, query, { owner, name, ...variables });
    const repository = (data as { repository?: Record<string, unknown> | null } | null)?.repository;
    const pr = GraphqlPr.safeParse(repository?.pr0);
    const repo = GraphqlRepo.safeParse(repository);
    if (!pr.success || !repo.success) throw new Error("GitHub returned an unexpected PR shape");
    const [snapshot] = await withCanMerge(
      ref.repo,
      await withNoCi(ref.host, ref.repo, [ref.number], [await snapshotFrom(ref.host, ref.repo, pr.data, repo.data)]),
    );
    return snapshot!;
  };

  const actionState = async (ref: PrRef) => {
    const [owner, name] = splitRepo(ref.repo);
    const parsed = ActionState.safeParse(
      await api.graphql(ref, ACTION_STATE_QUERY, { owner, name, number: ref.number }),
    );
    if (!parsed.success) throw new Error("GitHub returned an unexpected PR shape");
    return parsed.data.repository.pullRequest;
  };

  const readMergeTarget = async (ref: PrRef) => {
    const [owner, name] = splitRepo(ref.repo);
    const raw = await api.graphql(ref, MERGE_TARGET_QUERY, { owner, name, number: ref.number });
    const parsed = MergeTargetData.safeParse(raw);
    if (!parsed.success) throw new Error("GitHub returned an unexpected PR shape");
    return parsed.data;
  };

  /**
   * The newest submitted review the signed-in account left on the PR at this head with Sail's header, submitted
   * since `since` (an older one at the same head isn't the post that failed), or null. It is how a post that GitHub
   * answered with an error is told apart from one that never happened.
   */
  const findPostedReview = async (
    ref: PrRef,
    headOid: string,
    since: number,
    header?: string,
  ): Promise<{ id: number | null; url: string; body: string } | null> => {
    const [owner, name] = splitRepo(ref.repo);
    const raw = await api.graphql(ref, VIEWER_REVIEWS_QUERY, { owner, name, number: ref.number });
    const parsed = ViewerReviews.safeParse(raw);
    if (!parsed.success) return null;
    // A reviewer's own header is its whole first line: "… review · Codex" mustn't match "… review · Codex · o3".
    const ours = (body: string) =>
      header ? body.split("\n", 1)[0]!.trimEnd() === header.trimEnd() : body.startsWith(prReviewHeader());
    const found = parsed.data.repository.pullRequest.reviews.nodes.findLast(
      (r) =>
        r !== null &&
        r.viewerDidAuthor === true &&
        r.state.toUpperCase() !== "PENDING" &&
        r.commit?.oid.toLowerCase() === headOid.toLowerCase() &&
        ours(r.body ?? "") &&
        Date.parse(r.submittedAt ?? "") >= since - CLOCK_SKEW_MS,
    );
    return found ? { id: found.databaseId ?? null, url: found.url, body: found.body ?? "" } : null;
  };

  return {
    kind: "github",
    definition: GITHUB_HOST,
    capabilities: {
      autoMerge: true,
      reviewThreads: true,
      subIssues: true,
      milestones: true,
      ci: true,
    },
    ...reads,
    async listChecks(ref, headSha) {
      await requireSignedIn(ref.host);
      return asAppError(() => ci.listChecks(ref, headSha), "GitHub couldn't list the checks: ");
    },
    async getCiRun(host, repo, runId) {
      await requireSignedIn(host);
      return asAppError(() => ci.getCiRun(host, repo, runId), `GitHub couldn't read CI run ${runId}: `);
    },
    async getJobLog(host, repo, jobId) {
      await requireSignedIn(host);
      return asAppError(() => ci.getJobLog(host, repo, jobId), `GitHub couldn't read the log of job ${jobId}: `);
    },
    async rerunFailedJobs(host, repo, runId) {
      await requireSignedIn(host);
      await asAppError(() => ci.rerunFailedJobs(host, repo, runId), `GitHub couldn't rerun CI run ${runId}: `);
    },

    status: () => login().status.current(),
    checkStatus: () => login().status.check(),
    ensureStatus: () => login().status.ensure(),
    claims,
    reaches: (host) => login().status.signedInTo(host.toLowerCase()),
    requireSignedIn,
    ownAccounts,
    async mergeAllowed(at) {
      const { canMerge } = login();
      return canMerge ? ((await canMerge(at.repo)) ?? false) : null;
    },
    // The poll reads over GraphQL, which has a limit of its own.
    pollBudgetLow: (host) => login().rateLimits.low(host, "graphql"),
    holdsTasks: (host) => {
      const h = host.toLowerCase();
      return h === GITHUB || polls(h);
    },

    async readSnapshots(host, repo, numbers) {
      const [owner, name] = splitRepo(repo);
      const { query, variables } = pollQuery(numbers);
      const { data, errors } = await api.graphqlBatch({ host, repo }, query, { owner, name, ...variables });
      const repository = (data as { repository?: Record<string, unknown> | null } | null)?.repository ?? null;
      const repoParsed = repository ? GraphqlRepo.safeParse(repository) : null;
      const read = numbers.map(async (_, i) => {
        const pr = repository?.[`pr${i}`];
        const parsed = pr ? GraphqlPr.safeParse(pr) : null;
        if (parsed?.success && repoParsed?.success) return snapshotFrom(host, repo, parsed.data, repoParsed.data);
        return {
          error: errorFor(errors, `pr${i}`) ?? (pr ? "GitHub returned an unexpected PR shape" : "PR not found"),
        };
      });
      return withCanMerge(repo, await withNoCi(host, repo, numbers, await Promise.all(read)));
    },
    readSnapshot,

    async merge(ref, input) {
      // Read fresh rather than from the snapshot: the merge queue decides which mutation a merge is.
      const state = await actionState(ref);
      if (input.action === "disable_auto") {
        await api.graphql(ref, DISABLE_AUTO_MERGE_MUTATION, { pullRequestId: state.id });
        return;
      }
      if (input.expectedHeadOid && input.expectedHeadOid !== state.headRefOid) {
        throw new AppError("CONFLICT", "The PR has new commits since it was last checked. Review them, then merge.");
      }
      const auto =
        state.isMergeQueueEnabled === true ||
        (input.action === "auto" && !IMMEDIATELY_MERGEABLE.has(state.mergeStateStatus?.toUpperCase() ?? ""));
      const mergeMethod = input.method!.toUpperCase();
      // The commits a squash is written from are read only for a squash: the other methods keep their own messages.
      const message =
        mergeMethod === "SQUASH" ? squashMessageOf((await readMergeTarget(ref)).repository.pullRequest) : undefined;
      const fields = messageFields(mergeMethod, message);
      await api.graphql(ref, auto ? ENABLE_AUTO_MERGE_MUTATION : MERGE_MUTATION, {
        input: auto
          ? { pullRequestId: state.id, mergeMethod, ...fields }
          : { pullRequestId: state.id, mergeMethod, expectedHeadOid: state.headRefOid, ...fields },
      });
    },
    async mergeTarget(ref) {
      const parsed = await readMergeTarget(ref);
      const { pullRequest: pr, defaultBranchRef } = parsed.repository;
      const state = pr.state.toUpperCase();
      return {
        id: pr.id,
        state: state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open",
        headOid: pr.headRefOid,
        base: pr.baseRefName,
        baseExists: pr.baseRef !== null,
        defaultBranch: defaultBranchRef?.name ?? null,
        mergeState: asMergeState(pr.mergeStateStatus),
        mergeMethods: allowedMergeMethods(parsed.repository),
        squashMessage: squashMessageOf(pr),
      };
    },
    async mergeAt(ref, target, methods, beforeSend) {
      let refused: unknown;
      for (const method of methods) {
        try {
          await api.graphql(
            ref,
            MERGE_MUTATION,
            {
              input: {
                pullRequestId: target.id,
                mergeMethod: method.toUpperCase(),
                expectedHeadOid: target.headOid,
                ...messageFields(method.toUpperCase(), target.squashMessage),
              },
            },
            { beforeSend },
          );
          return method;
        } catch (error) {
          // Only a refusal of the method itself moves on to the next; anything else (a conflict, a stale head) won't
          // change with another method.
          if (!METHOD_NOT_ALLOWED.test(messageOf(error))) throw error;
          refused = error;
        }
      }
      throw refused;
    },
    async prHead(ref) {
      await requireSignedIn(ref.host);
      return asAppError(async () => (await actionState(ref)).headRefOid);
    },
    async prBase(ref) {
      await requireSignedIn(ref.host);
      return asAppError(async () => baseOf(await actionState(ref)));
    },
    async postReview(ref, input) {
      await requireSignedIn(ref.host);
      try {
        const state = await actionState(ref);
        const { id, headRefOid: head } = state;
        const sha = input.reviewedSha.toLowerCase();
        if (sha.length < 7 || !(head.toLowerCase().startsWith(sha) || sha.startsWith(head.toLowerCase()))) {
          throw new StaleReviewError(head, input.reviewedSha);
        }
        if (input.base) {
          const unnamed = "a branch GitHub doesn't name";
          const now = baseOf(state);
          if (!now.ref || now.ref !== input.base.ref || now.changedAt !== input.base.changedAt) {
            throw new StaleBaseError(now.ref ?? unnamed, input.base.ref ?? unnamed);
          }
        }
        // After the last read, immediately before each send (a resend with a fresh token too): the caller's last word
        // on posting at all.
        const beforeSend = refusable(input.beforePost);
        const post = (comments: readonly ReviewComment[], body: string) =>
          api.graphql(
            ref,
            POST_REVIEW_MUTATION,
            {
              input: {
                pullRequestId: id,
                commitOID: head,
                event: REVIEW_EVENTS[input.event ?? "comment"],
                body,
                ...(comments.length > 0
                  ? { threads: comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: c.body })) }
                  : {}),
              },
            },
            { beforeSend },
          );
        // GitHub can create the review and still answer with an error ("internal error, try again"): a review that is
        // there counts as posted, or the retry would review the same commit twice. Only after an error that may be
        // that: a clear refusal posted nothing, and an older review at this head must not stand in for it.
        const landed = async (error: unknown, folded: number): Promise<PostedReview | null> => {
          if (!isTransientHostError(error)) return null;
          try {
            const found = await findPostedReview(ref, head, startedAt, input.header);
            return found ? { id: found.id, url: found.url, headOid: head, folded } : null;
          } catch {
            // The lookup failing says nothing: the original error is the one to report.
            return null;
          }
        };
        const startedAt = Date.now();
        let data: unknown;
        let folded = 0;
        try {
          data = await post(input.comments, input.body);
        } catch (error) {
          const already = await landed(error, 0);
          if (already) return already;
          // One comment on a line the diff doesn't touch refuses the whole review: say it in the body instead. A
          // failure that may pass (GitHub's own error, the network) is retried as it was, not changed.
          if (
            !(error instanceof GithubApiError) ||
            error.kind !== "response" ||
            isTransientHostError(error) ||
            input.comments.length === 0
          ) {
            throw error;
          }
          try {
            data = await post([], foldReviewComments(input.body, input.comments));
          } catch (retryError) {
            const foldedReview = await landed(retryError, input.comments.length);
            if (foldedReview) return foldedReview;
            throw retryError;
          }
          folded = input.comments.length;
        }
        const posted = PostedReviewData.safeParse(data);
        if (!posted.success) throw new Error("GitHub returned an unexpected review shape");
        const review = posted.data.addPullRequestReview.pullRequestReview;
        return { id: review.databaseId ?? null, url: review.url, headOid: head, folded };
      } catch (error) {
        if (error instanceof CallerRefusal) throw error.cause;
        if (error instanceof AppError) throw error;
        // Say whose failure it is: the card would otherwise read like one of ours. The reason stays, so a caller can
        // tell a failure that may pass from one that won't.
        const message = `GitHub couldn't post the review: ${messageOf(error)}`;
        if (error instanceof GithubApiError) throw new GithubApiError(error.kind, error.host, message, error.resetAt);
        throw new AppError("VALIDATION", message);
      }
    },
    async reviewThreads(ref) {
      await requireSignedIn(ref.host);
      const [owner, name] = splitRepo(ref.repo);
      return asAppError(async () => {
        const parsed = ThreadState.safeParse(
          await api.graphql(ref, THREAD_STATE_QUERY, { owner, name, number: ref.number }),
        );
        if (!parsed.success) throw new Error("GitHub returned an unexpected PR shape");
        const pr = parsed.data.repository.pullRequest;
        return {
          headOid: pr.headRefOid,
          commits: pr.commits.nodes.flatMap((n) => (n ? [n.commit.oid] : [])),
          threads: mapReviewThreadDetails(pr.reviewThreads.nodes, login().ownLogins()),
        };
      });
    },
    async listOpenPrs(host, repo) {
      await requireSignedIn(host);
      return asAppError(() => repoPrs.listOpenPrs(host, repo));
    },
    async readRepoPr(ref, options) {
      await requireSignedIn(ref.host);
      const own = login().ownLogins();
      const pr = await asAppError(() => repoPrs.readRepoPr(ref, own, options));
      return own.users.size > 0 ? { ...pr, owners: [...own.users] } : pr;
    },
    async unchangedSince(ref, base, head, baseRef) {
      await requireSignedIn(ref.host);
      return asAppError(() => repoPrs.unchangedSince(ref, base, head, baseRef));
    },
    async postComment(ref, body, beforePost) {
      await requireSignedIn(ref.host);
      return asAppError(
        () => repoPrs.postComment(ref, body, refusable(beforePost)),
        "GitHub couldn't post the comment: ",
      );
    },
    async editComment(at, nodeId, body, beforePost) {
      await requireSignedIn(at.host);
      return asAppError(
        () => repoPrs.editComment(at, nodeId, body, refusable(beforePost)),
        "GitHub couldn't edit the comment: ",
      );
    },
    async replyOnThread(at, threadId, body) {
      await requireSignedIn(at.host);
      await asAppError(() => repoPrs.replyOnThread(at, threadId, body), "GitHub couldn't reply on the thread: ");
    },
    async resolveReviewThread(at, threadId) {
      await requireSignedIn(at.host);
      try {
        await api.graphql(at, RESOLVE_THREAD_MUTATION, { threadId });
      } catch (error) {
        throw toAppError(error, "GitHub couldn't resolve the review thread: ");
      }
    },
    async openPrFrom(at, branch) {
      await requireSignedIn(at.host);
      const [owner, name] = splitRepo(at.repo);
      return asAppError(async () => {
        const parsed = EpicPrData.safeParse(await api.graphql(at, EPIC_PR_QUERY, { owner, name, head: branch }));
        if (!parsed.success) throw new Error("GitHub returned an unexpected repository shape");
        const open = ownPrInto(parsed.data.repository, parsed.data.repository.defaultBranchRef?.name);
        return open ? { number: open.number, url: open.url } : null;
      });
    },
    async mergesOf(at, branch) {
      const [owner, name] = splitRepo(at.repo);
      const parsed = BranchMerges.safeParse(await api.graphql(at, BRANCH_MERGES_QUERY, { owner, name, head: branch }));
      if (!parsed.success) throw new Error("GitHub returned an unexpected repository shape");
      const { defaultBranchRef, pullRequests } = parsed.data.repository;
      return pullRequests.nodes.flatMap((pr) =>
        // A fork's branch of the same name isn't this repository's.
        pr?.mergedAt && !pr.isCrossRepository && pr.baseRefName === defaultBranchRef?.name
          ? [{ url: pr.url, mergedAt: pr.mergedAt }]
          : [],
      );
    },
    async ensurePr(input) {
      await requireSignedIn(input.host);
      const [owner, name] = splitRepo(input.repo);
      return asAppError(async () => {
        const parsed = EpicPrData.safeParse(await api.graphql(input, EPIC_PR_QUERY, { owner, name, head: input.head }));
        if (!parsed.success) throw new Error("GitHub returned an unexpected repository shape");
        const repository = parsed.data.repository;
        const base = repository.defaultBranchRef?.name;
        if (!base) throw new Error("Can't tell the repository's default branch");
        if (base === input.head) throw new Error(`The epic's branch can't be the default branch (${base})`);
        const open = ownPrInto(repository, base);
        if (open) return { number: open.number, url: open.url, created: false };
        const created = CreatedPr.safeParse(
          await api.graphql(input, CREATE_PR_MUTATION, {
            input: {
              repositoryId: repository.id,
              baseRefName: base,
              headRefName: input.head,
              title: input.title,
              body: input.body,
              draft: true,
            },
          }),
        );
        if (!created.success) throw new Error("GitHub returned an unexpected PR shape");
        return { ...created.data.createPullRequest.pullRequest, created: true };
      });
    },
    async continuePr(ref, head) {
      await requireSignedIn(ref.host);
      const [owner, name] = splitRepo(ref.repo);
      return asAppError(async () => {
        const old = await reads.getPr(ref);
        const parsed = EpicPrData.safeParse(await api.graphql(ref, EPIC_PR_QUERY, { owner, name, head }));
        if (!parsed.success) throw new Error("GitHub returned an unexpected repository shape");
        const { repository } = parsed.data;
        const open = ownPrInto(repository, old.baseRef);
        if (open) return { number: open.number, url: open.url, created: false };
        const carriesOn = `Carries on from #${old.number}, whose branch \`${old.headRef}\` is left as it is.`;
        const created = CreatedPr.safeParse(
          await api.graphql(ref, CREATE_PR_MUTATION, {
            input: {
              repositoryId: repository.id,
              baseRefName: old.baseRef,
              headRefName: head,
              title: old.title,
              body: [old.body.trim(), carriesOn].filter(Boolean).join("\n\n"),
              draft: old.draft,
            },
          }),
        );
        if (!created.success) throw new Error("GitHub returned an unexpected PR shape");
        return { ...created.data.createPullRequest.pullRequest, created: true };
      });
    },
    async ensureBranch(at, branch) {
      const problem = branchNameProblem(branch);
      if (problem) throw new AppError("VALIDATION", `${branch} isn't a branch name git takes: ${problem}`);
      await requireSignedIn(at.host);
      const [owner, name] = splitRepo(at.repo);
      const read = async () => {
        const parsed = EpicBranchData.safeParse(
          await api.graphql(at, EPIC_BRANCH_QUERY, { owner, name, ref: `refs/heads/${branch}` }),
        );
        if (!parsed.success) throw new Error("GitHub returned an unexpected repository shape");
        return parsed.data.repository;
      };
      return asAppError(async (): Promise<HostBranch> => {
        const repository = await read();
        const base = repository.defaultBranchRef;
        if (!base?.target) {
          throw new AppError("VALIDATION", `${at.repo} is empty: it has no default branch to start the branch from`);
        }
        if (base.name === branch) {
          throw new AppError("VALIDATION", `The epic's branch can't be the default branch (${base.name})`);
        }
        const found = { branch, defaultBranch: base.name, created: false };
        if (repository.ref) return found;
        try {
          // A new ref only: GitHub refuses one that exists rather than move it.
          await api.graphql(at, CREATE_REF_MUTATION, {
            input: { repositoryId: repository.id, name: `refs/heads/${branch}`, oid: base.target.oid },
          });
        } catch (error) {
          // Made by someone else since the read: theirs is used, as a branch that was already there is.
          if ((await read().catch(() => null))?.ref) return found;
          throw error;
        }
        return { ...found, created: true };
      });
    },
    async findBranch(at, branch) {
      await requireSignedIn(at.host);
      const [owner, name] = splitRepo(at.repo);
      return asAppError(async () => {
        const parsed = EpicBranchData.safeParse(
          await api.graphql(at, EPIC_BRANCH_QUERY, { owner, name, ref: `refs/heads/${branch}` }),
        );
        if (!parsed.success) throw new Error("GitHub returned an unexpected repository shape");
        const { ref, defaultBranchRef } = parsed.data.repository;
        return { exists: ref?.name === branch, defaultBranch: defaultBranchRef?.name ?? null };
      });
    },
    async listBranches(at, query) {
      await requireSignedIn(at.host);
      const [owner, name] = splitRepo(at.repo);
      return asAppError(async () => {
        const parsed = BranchesData.safeParse(
          await api.graphql(at, BRANCHES_QUERY, { owner, name, query: query.trim() || null }),
        );
        if (!parsed.success) throw new Error("GitHub returned an unexpected repository shape");
        const { refs, defaultBranchRef } = parsed.data.repository;
        return {
          defaultBranch: defaultBranchRef?.name ?? null,
          branches: refs.nodes.flatMap((node) => (node ? [node.name] : [])),
          more: refs.pageInfo.hasNextPage,
        };
      });
    },
    async setPrBody(ref, body) {
      await requireSignedIn(ref.host);
      const [owner, name] = splitRepo(ref.repo);
      await asAppError(async () => {
        const parsed = PrId.safeParse(await api.graphql(ref, PR_ID_QUERY, { owner, name, number: ref.number }));
        if (!parsed.success) throw new Error("GitHub returned an unexpected PR shape");
        await api.graphql(ref, UPDATE_PR_BODY_MUTATION, {
          input: { pullRequestId: parsed.data.repository.pullRequest.id, body },
        });
      });
    },
    async getMilestone(ref) {
      const parsed = MilestoneJson.safeParse(
        await api.rest(ref, `/repos/${encodedRepo(ref.repo)}/milestones/${ref.number}`),
      );
      if (!parsed.success) throw new Error("GitHub's answer for the milestone wasn't in the expected shape");
      const milestone = parsed.data;
      return {
        number: milestone.number,
        url: milestone.html_url,
        title: milestone.title,
        description: milestone.description ?? "",
        state: milestone.state === "closed" ? "closed" : "open",
      };
    },
    async listMilestoneIssues(ref) {
      const path = `/repos/${encodedRepo(ref.repo)}/issues?milestone=${ref.number}&state=open&sort=created&direction=asc`;
      const urls: string[] = [];
      // At most 1000: the import takes the first 50 and only counts the rest.
      for (let page = 1; page <= 10; page += 1) {
        const body = await api.rest(ref, `${path}&per_page=100&page=${page}`);
        const items = z.array(MilestoneIssueJson).safeParse(body);
        if (!items.success) throw new Error("GitHub's answer for the milestone's issues wasn't in the expected shape");
        urls.push(
          ...items.data
            .filter((i) => i.pull_request == null)
            .map((i) => i.html_url)
            .filter((u) => /^https?:\/\//.test(u)),
        );
        if (items.data.length < 100) break;
      }
      return [...new Set(urls)];
    },
    async listSubIssues(ref) {
      const path = `/repos/${encodedRepo(ref.repo)}/issues/${ref.number}/sub_issues`;
      const urls: string[] = [];
      // GitHub serves at most 100 a page, and an issue holds at most 100 sub-issues.
      for (let page = 1; page <= 10; page += 1) {
        const body = await api.rest(ref, `${path}?per_page=100&page=${page}`);
        const items = z.array(SubIssueJson).safeParse(body);
        if (!items.success) throw new Error("GitHub's answer for the sub-issues wasn't in the expected shape");
        urls.push(...items.data.map((i) => i.html_url).filter((u) => /^https?:\/\//.test(u)));
        if (items.data.length < 100) break;
      }
      return [...new Set(urls)];
    },
    agentHints: githubAgentHints,

    start() {
      // Not one more check for each store: they may have one status between them.
      void login().status.ensure();
      leaveTimer ??= timers.every("GitHub login", GH_STATUS_INTERVAL_MS, () => void login().status.check());
    },
    stop() {
      leaveTimer?.();
      leaveTimer = null;
    },
  };
}

function splitRepo(repo: string): [string, string] {
  const slash = repo.indexOf("/");
  return [repo.slice(0, slash), repo.slice(slash + 1)];
}

/** GitHub's message for the error whose path runs through the alias, if any. */
function errorFor(errors: readonly GraphqlError[], alias: string): string | null {
  return (errors.find((e) => e.path?.includes(alias)) ?? errors[0])?.message ?? null;
}
