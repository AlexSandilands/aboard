import type { RunGh } from "../integrations/git/gh.ts";
import { createGitHosts, gitHostActions, gitHostIssues } from "../integrations/git/gitHosts.ts";
import { createGithubHost } from "../integrations/git/githubHost.ts";
import type { GraphqlPr, GraphqlRepo } from "../integrations/git/githubSnapshot.ts";
import { createPrMerges } from "../integrations/git/prMerge.ts";
import { createMergeClaims, type MergeClaims } from "../services/mergeClaims.ts";
import { createPrPoller, type PollLogger, type PrPollerServices } from "../integrations/git/prPoller.ts";
import type { FetchFn } from "../integrations/t3/t3.ts";
import type { TasksService } from "../services/types.ts";

export interface FakePr extends GraphqlPr {
  /** What the fresh read before a merge reports. */
  mergeStateStatus?: string;
  /** What the poll reads for `mergeStateStatus`; nothing when unset. */
  polledMergeState?: string;
  isMergeQueueEnabled?: boolean;
  /** When its base branch was last changed. */
  baseChangedAt?: string;
  /** The branch it goes into was deleted. */
  baseDeleted?: boolean;
  /** The PR's commits, oldest first, for the fresh thread read; its head alone when unset. */
  history?: string[];
  /** The PR's commit messages for the merge read, oldest first; one commit titled like the PR when unset. */
  messages?: { headline: string; body?: string; merge?: boolean }[];
  /** How many commits the PR has, when more than `messages` holds. */
  commitCount?: number;
}

/** A check a branch requires: from any source, or from one app only. */
type RequiredByBranch = string | { name: string; app: number };

/**
 * A stand-in for `gh` and GitHub's GraphQL API, holding PRs by `owner/name#number`. It answers the
 * poll, the pre-merge read and the three merge mutations, and records every request.
 */
export function createFakeGithub(opts: { hosts?: string[] } = {}) {
  const hosts = opts.hosts ?? ["github.com"];
  const prs = new Map<string, FakePr>();
  const repos = new Map<string, GraphqlRepo>();
  const requests: { url: string; operation: string; variables: Record<string, unknown> }[] = [];
  const mutations: { operation: string; input: Record<string, unknown> }[] = [];
  /** GitHub's error messages for the next mutations, one each, to test failures. */
  const failNextMutations: string[] = [];
  /** Refuse the next review that has inline threads, as GitHub does for a line outside the diff. */
  let failNextThreadedReview = false;
  let reviewCount = 0;
  /** What the lookup for CI answers: by default nothing it can tell from, which keeps the merge gate's long wait. */
  let noCiAnswer: () => unknown = () => ({ data: { repository: null } });
  /** An error for the next review post, which GitHub may or may not have created before answering with it. */
  let failNextReview: { message: string; landed: boolean } | null = null;
  let failNextMerge: string | null = null;
  /** Requests answered 401 (the token refused) before GitHub reads them, by operation, each with what happens meanwhile. */
  const unauthorizedNext = new Map<string, () => void>();
  /**
   * Branches by `owner/name`, each name to its commit; the default branch is `main`. A repository not set has `main`
   * alone, and an empty map is an empty repository.
   */
  const branches = new Map<string, Map<string, string>>();
  /** The default branch's name in every repository, for a test that renames it. */
  const defaults = { branch: "main" };
  /** The checks each branch requires, by `owner/name@branch`; none when unset. "fail": GitHub can't say. */
  const requiredChecks = new Map<string, { rulesets?: RequiredByBranch[]; classic?: RequiredByBranch[] } | "fail">();
  const branchesOf = (repo: string): Map<string, string> => {
    let found = branches.get(repo);
    if (!found) branches.set(repo, (found = new Map([["main", `oid-${repo}-main`]])));
    return found;
  };
  /** Somebody else makes the branch between the next branch read and its CreateRef. */
  let raceNextCreateRef = false;
  /** The reviews the signed-in account has posted, by PR key. */
  const reviews = new Map<
    string,
    { databaseId: number; url: string; body: string; oid: string; submittedAt?: string }[]
  >();

  const repoOf = (owner: string, name: string): GraphqlRepo | undefined =>
    repos.get(`${owner}/${name}`) ??
    ([...prs.keys()].some((k) => k.startsWith(`${owner}/${name}#`))
      ? {
          squashMergeAllowed: true,
          mergeCommitAllowed: true,
          rebaseMergeAllowed: false,
          autoMergeAllowed: true,
          viewerPermission: "WRITE",
          defaultBranchRef: { name: defaults.branch },
        }
      : undefined);

  const repoMergeSettings = (owner: string, name: string) => {
    const { mergeCommitAllowed, squashMergeAllowed, rebaseMergeAllowed } = repoOf(owner, name) ?? {};
    return { mergeCommitAllowed, squashMergeAllowed, rebaseMergeAllowed };
  };

  const prById = (id: unknown): FakePr => {
    const pr = [...prs.entries()].find(([key]) => `PR_${key}` === id)?.[1];
    if (!pr) throw new Error(`fake github: no PR ${String(id)}`);
    return pr;
  };

  const handle = (query: string, variables: Record<string, unknown>): unknown => {
    const operation = /^(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "anonymous";
    // GitHub refuses the whole document when a connection asks for more than 100 nodes.
    for (const match of query.matchAll(/\b(first|last):\s*(\d+)/g)) {
      if (Number(match[2]) > 100) {
        const message = `Requesting ${match[2]} records on the connection exceeds the \`${match[1]}\` limit of 100 records.`;
        return { data: null, errors: [{ type: "EXCESSIVE_PAGE_SIZE", message }] };
      }
    }
    if (operation === "PollPullRequests") {
      const { owner, name } = variables as { owner: string; name: string };
      const repo = repoOf(owner, name);
      if (!repo) {
        return {
          data: { repository: null },
          errors: [{ type: "NOT_FOUND", path: ["repository"], message: `Could not resolve to a Repository` }],
        };
      }
      const repository: Record<string, unknown> = { ...repo };
      const errors: unknown[] = [];
      for (const [key, value] of Object.entries(variables)) {
        const match = /^n(\d+)$/.exec(key);
        if (!match) continue;
        const alias = `pr${match[1]}`;
        const pr = prs.get(`${owner}/${name}#${String(value)}`);
        repository[alias] = pr
          ? {
              ...pr,
              baseRef: pr.baseDeleted ? null : { id: `REF_${pr.baseRefName}` },
              mergeStateStatus: pr.polledMergeState,
              polledMergeState: undefined,
              isMergeQueueEnabled: undefined,
            }
          : null;
        if (!pr) {
          errors.push({
            type: "NOT_FOUND",
            path: ["repository", alias],
            message: `Could not resolve to a PullRequest with the number of ${String(value)}.`,
          });
        }
      }
      return errors.length > 0 ? { data: { repository }, errors } : { data: { repository } };
    }
    if (operation === "RepositoryCi") return noCiAnswer();
    if (operation === "PullRequestActionState") {
      const { owner, name, number } = variables as { owner: string; name: string; number: number };
      const key = `${owner}/${name}#${number}`;
      const pr = prs.get(key);
      if (!pr) return { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest" }] };
      return {
        data: {
          repository: {
            pullRequest: {
              id: `PR_${key}`,
              headRefOid: pr.headRefOid,
              baseRefName: pr.baseRefName,
              timelineItems: { nodes: pr.baseChangedAt ? [{ createdAt: pr.baseChangedAt }] : [] },
              isMergeQueueEnabled: pr.isMergeQueueEnabled ?? false,
              mergeStateStatus: pr.mergeStateStatus ?? "CLEAN",
            },
          },
        },
      };
    }
    if (operation === "PullRequestViewerReviews") {
      const { owner, name, number } = variables as { owner: string; name: string; number: number };
      const key = `${owner}/${name}#${number}`;
      if (!prs.has(key))
        return { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest" }] };
      const nodes = (reviews.get(key) ?? []).map((r) => ({
        databaseId: r.databaseId,
        url: r.url,
        state: "COMMENTED",
        submittedAt: r.submittedAt ?? new Date().toISOString(),
        viewerDidAuthor: true,
        body: r.body,
        commit: { oid: r.oid },
      }));
      return { data: { repository: { pullRequest: { reviews: { nodes } } } } };
    }
    if (operation === "PullRequestThreads") {
      const { owner, name, number } = variables as { owner: string; name: string; number: number };
      const pr = prs.get(`${owner}/${name}#${number}`);
      if (!pr) return { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest" }] };
      const oids = pr.history ?? (pr.headRefOid ? [pr.headRefOid] : []);
      return {
        data: {
          repository: {
            pullRequest: {
              headRefOid: pr.headRefOid,
              commits: { nodes: oids.map((oid) => ({ commit: { oid } })) },
              reviewThreads: pr.reviewThreads ?? { nodes: [] },
            },
          },
        },
      };
    }
    if (operation === "PullRequestId") {
      const { owner, name, number } = variables as { owner: string; name: string; number: number };
      return { data: { repository: { pullRequest: { id: `PR_${owner}/${name}#${number}` } } } };
    }
    if (operation === "PullRequestMergeTarget") {
      const { owner, name, number } = variables as { owner: string; name: string; number: number };
      const key = `${owner}/${name}#${number}`;
      const pr = prs.get(key);
      if (!pr) return { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest" }] };
      const messages = pr.messages ?? [{ headline: pr.title }];
      return {
        data: {
          repository: {
            ...repoMergeSettings(owner, name),
            defaultBranchRef: { name: defaults.branch },
            pullRequest: {
              id: `PR_${key}`,
              state: pr.state,
              headRefOid: pr.headRefOid,
              baseRefName: pr.baseRefName ?? "main",
              baseRef: pr.baseDeleted ? null : { name: pr.baseRefName ?? "main" },
              mergeStateStatus: pr.mergeStateStatus ?? "CLEAN",
              title: pr.title,
              number,
              commits: {
                totalCount: pr.commitCount ?? messages.length,
                nodes: messages.map((m) => ({
                  commit: {
                    message: m.body ? `${m.headline}\n\n${m.body}` : m.headline,
                    parents: { totalCount: m.merge ? 2 : 1 },
                  },
                })),
              },
            },
          },
        },
      };
    }
    if (operation === "EpicPullRequest") {
      const { owner, name, head } = variables as { owner: string; name: string; head: string };
      const nodes = [...prs.entries()]
        .filter(([key, pr]) => key.startsWith(`${owner}/${name}#`) && pr.headRefName === head && pr.state === "OPEN")
        .map(([key, pr]) => {
          const number = Number(key.slice(key.indexOf("#") + 1));
          const url = `https://github.com/${owner}/${name}/pull/${number}`;
          return { number, url, baseRefName: pr.baseRefName, isCrossRepository: pr.isCrossRepository ?? false };
        });
      return {
        data: {
          repository: {
            id: `R_${owner}/${name}`,
            defaultBranchRef: { name: defaults.branch },
            pullRequests: { nodes },
          },
        },
      };
    }
    if (operation === "BranchMerges") {
      const { owner, name, head } = variables as { owner: string; name: string; head: string };
      const nodes = [...prs.entries()]
        .filter(([key, pr]) => key.startsWith(`${owner}/${name}#`) && pr.headRefName === head && pr.state === "MERGED")
        .map(([key, pr]) => ({
          url: `https://github.com/${owner}/${name}/pull/${key.slice(key.indexOf("#") + 1)}`,
          baseRefName: pr.baseRefName,
          isCrossRepository: pr.isCrossRepository ?? false,
          mergedAt: pr.mergedAt ?? null,
        }));
      return { data: { repository: { defaultBranchRef: { name: defaults.branch }, pullRequests: { nodes } } } };
    }
    if (operation === "Branches") {
      const { owner, name, query: search } = variables as { owner: string; name: string; query: string | null };
      const names = [...branchesOf(`${owner}/${name}`).keys()].filter((b) => !search || b.includes(search));
      return {
        data: {
          repository: {
            defaultBranchRef: { name: defaults.branch },
            refs: { pageInfo: { hasNextPage: false }, nodes: names.map((n) => ({ name: n })) },
          },
        },
      };
    }
    if (operation === "EpicBranch") {
      const { owner, name, ref } = variables as { owner: string; name: string; ref: string };
      const held = branchesOf(`${owner}/${name}`);
      const main = held.get(defaults.branch);
      return {
        data: {
          repository: {
            id: `R_${owner}/${name}`,
            defaultBranchRef: main ? { name: defaults.branch, target: { oid: main } } : null,
            ref: held.has(ref.replace(/^refs\/heads\//, "")) ? { name: ref.replace(/^refs\/heads\//, "") } : null,
          },
        },
      };
    }
    const input = (variables.input ?? variables) as Record<string, unknown>;
    if (operation === "CreatePullRequest") {
      mutations.push({ operation, input });
      const repo = String(input.repositoryId).slice(2);
      const number = 100 + [...prs.keys()].filter((k) => k.startsWith(`${repo}#`)).length;
      prs.set(`${repo}#${number}`, {
        ...fakePr({ number, title: String(input.title) }),
        headRefName: String(input.headRefName),
        baseRefName: String(input.baseRefName),
        isDraft: input.draft === true,
      });
      return {
        data: { createPullRequest: { pullRequest: { number, url: `https://github.com/${repo}/pull/${number}` } } },
      };
    }
    mutations.push({ operation, input });
    const message = failNextMutations.shift();
    if (message !== undefined) {
      return { data: null, errors: [{ type: "UNPROCESSABLE", message }] };
    }
    if (operation === "CreateRef") {
      const held = branchesOf(String(input.repositoryId).slice(2));
      const branch = String(input.name).replace(/^refs\/heads\//, "");
      if (raceNextCreateRef) {
        raceNextCreateRef = false;
        held.set(branch, "oid-theirs");
      }
      if (held.has(branch)) {
        return {
          data: null,
          errors: [{ type: "UNPROCESSABLE", message: `A ref named "refs/heads/${branch}" already exists` }],
        };
      }
      held.set(branch, String(input.oid));
      return { data: { createRef: { ref: { name: branch } } } };
    }
    if (operation === "ResolveReviewThread") {
      const thread = [...prs.values()]
        .flatMap((p) => p.reviewThreads?.nodes ?? [])
        .find((t) => t?.id === input.threadId);
      if (!thread) return { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }] };
      thread.isResolved = true;
      return { data: { resolveReviewThread: { thread: { id: thread.id, isResolved: true } } } };
    }
    const pr = prById(input.pullRequestId);
    if (operation === "PostPullRequestReview") {
      if (failNextThreadedReview && Array.isArray(input.threads)) {
        failNextThreadedReview = false;
        mutations.pop();
        mutations.push({ operation: `${operation} (refused)`, input });
        return { data: null, errors: [{ type: "UNPROCESSABLE", message: "Line must be part of the diff" }] };
      }
      const refused = failNextReview;
      failNextReview = null;
      reviewCount += 1;
      const id = 900 + reviewCount;
      const url = `https://github.com/o/r/pull/7#pullrequestreview-${id}`;
      if (!refused || refused.landed) {
        const key = [...prs.entries()].find(([, p]) => p === pr)![0];
        reviews.set(key, [
          ...(reviews.get(key) ?? []),
          { databaseId: id, url, body: String(input.body), oid: String(input.commitOID) },
        ]);
      }
      if (refused) return { data: null, errors: [{ type: "INTERNAL", message: refused.message }] };
      return { data: { addPullRequestReview: { pullRequestReview: { databaseId: id, url } } } };
    }
    if (operation === "MergePullRequest") {
      // As GitHub: a method the repository's settings turn off is refused, with its message for that method.
      const [, owner, name] = /^PR_([^/]+)\/([^#]+)#/.exec(String(input.pullRequestId)) ?? [];
      const settings = repoMergeSettings(owner ?? "", name ?? "");
      const refusal = {
        MERGE: settings.mergeCommitAllowed ? null : "Merge commits are not allowed on this repository.",
        SQUASH: settings.squashMergeAllowed ? null : "Squash merges are not allowed on this repository.",
        REBASE: settings.rebaseMergeAllowed ? null : "Rebase merges are not allowed on this repository.",
      }[String(input.mergeMethod) as "MERGE" | "SQUASH" | "REBASE"];
      if (refusal) return { data: null, errors: [{ type: "UNPROCESSABLE", message: refusal }] };
      const failed = failNextMerge;
      failNextMerge = null;
      if (failed) return { data: null, errors: [{ type: "FORBIDDEN", message: failed }] };
      // As GitHub: a merge names the head it checked, and a push since then refuses it.
      if (input.expectedHeadOid && input.expectedHeadOid !== pr.headRefOid) {
        return {
          data: null,
          errors: [{ type: "UNPROCESSABLE", message: "Head branch was modified. Review and try the merge again." }],
        };
      }
      if (pr.state === "MERGED") {
        return { data: null, errors: [{ type: "UNPROCESSABLE", message: "Pull request is already merged" }] };
      }
      pr.state = "MERGED";
      pr.mergedAt = new Date().toISOString();
    } else if (operation === "EnableAutoMerge") pr.autoMergeRequest = { mergeMethod: String(input.mergeMethod) };
    else if (operation === "DisableAutoMerge") pr.autoMergeRequest = null;
    else if (operation === "UpdatePullRequestBody") return { data: { updatePullRequest: { clientMutationId: null } } };
    else throw new Error(`fake github: unknown operation ${operation}`);
    return { data: { [operation]: { clientMutationId: null } } };
  };

  /** The REST reads of what a branch requires (githubRequiredChecks.ts), or null for any other request. */
  const branchRules = (url: string): Response | null => {
    const match = /\/repos\/([^/]+\/[^/]+)\/(rules\/)?branches\/([^/?]+)$/.exec(url);
    if (!match) return null;
    const [, repo, rules, encoded] = match;
    const branch = decodeURIComponent(encoded!);
    requests.push({ url, operation: rules ? "BranchRules" : "BranchProtection", variables: { repo, branch } });
    const required = requiredChecks.get(`${repo}@${branch}`) ?? {};
    if (required === "fail") return Response.json({ message: "Server Error" }, { status: 500 });
    return Response.json(
      rules
        ? [
            { type: "deletion" },
            {
              type: "required_status_checks",
              parameters: {
                required_status_checks: (required.rulesets ?? []).map((c) =>
                  typeof c === "string" ? { context: c } : { context: c.name, integration_id: c.app },
                ),
              },
            },
          ]
        : {
            name: branch,
            protection: {
              required_status_checks: {
                contexts: (required.classic ?? []).map((c) => (typeof c === "string" ? c : c.name)),
                checks: (required.classic ?? []).map((c) =>
                  typeof c === "string" ? { context: c, app_id: null } : { context: c.name, app_id: c.app },
                ),
              },
            },
          },
    );
  };

  const fetch: FetchFn = async (url, init) => {
    const rules = branchRules(url);
    if (rules) return rules;
    const body = JSON.parse(init?.body as string) as { query: string; variables: Record<string, unknown> };
    const operation = /^(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? "anonymous";
    requests.push({ url, operation, variables: body.variables });
    const refused = unauthorizedNext.get(operation);
    if (refused) {
      unauthorizedNext.delete(operation);
      refused();
      return new Response("", { status: 401 });
    }
    return Response.json(handle(body.query, body.variables));
  };

  const runGh: RunGh = async (args) => {
    if (args[0] === "--version") return "gh version 2.96.0";
    if (args[0] === "auth" && args[1] === "status") {
      return JSON.stringify({
        hosts: Object.fromEntries(hosts.map((host) => [host, [{ state: "success", active: true, host, login: "me" }]])),
      });
    }
    // Built at runtime so no token-shaped literal sits in the source.
    if (args[0] === "auth" && args[1] === "token") return ["fake", "credential", args[3]].join("-");
    throw new Error(`fake gh: unexpected args ${args.join(" ")}`);
  };

  return {
    prs,
    repos,
    requests,
    mutations,
    branches,
    defaults,
    requiredChecks,
    fetch,
    runGh,
    /** Somebody else makes the branch just before the next CreateRef, which GitHub then refuses. */
    raceNextCreateRef() {
      raceNextCreateRef = true;
    },
    failNextMutation(message: string) {
      failNextMutations.push(message);
    },
    /** What the next lookups for a repository's CI answer (githubNoCi.ts). */
    answerNoCi(answer: () => unknown) {
      noCiAnswer = answer;
    },
    failNextThreadedReview() {
      failNextThreadedReview = true;
    },
    /** The next review post answers with this error; with `landed`, GitHub created the review all the same. */
    failNextReview(message: string, how: { landed: boolean }) {
      failNextReview = { message, landed: how.landed };
    },
    /** The next request of `operation` is answered 401, its token refused, with nothing done; `meanwhile` runs first. */
    unauthorizedNext(operation: string, meanwhile: () => void = () => {}) {
      unauthorizedNext.set(operation, meanwhile);
    },
    /** The next merge is refused with this message, and nothing merges. */
    failNextMerge(message: string) {
      failNextMerge = message;
    },
    reviews,
  };
}

/** An open PR with passing checks, ready to merge. */
export function fakePr(overrides: Partial<FakePr> = {}): FakePr {
  return {
    title: "Add poller",
    state: "OPEN",
    isDraft: false,
    reviewDecision: "APPROVED",
    mergeable: "MERGEABLE",
    headRefName: "feat/poller",
    baseRefName: "main",
    headRefOid: "head-1",
    updatedAt: "2026-10-01T10:00:00Z",
    autoMergeRequest: null,
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: { nodes: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] },
            },
          },
        },
      ],
    },
    ...overrides,
  };
}

/**
 * The board's git host pieces wired around one GitHub host, as integrations/index.ts wires them: the poller, the
 * merges, Sail's actions and the host's status, flattened into one object for tests.
 */
export function createGithubStack(deps: {
  services: () => PrPollerServices & { tasks: Pick<TasksService, "summary">; mergeClaims?: MergeClaims };
  runGh?: RunGh;
  fetch?: FetchFn;
  log?: PollLogger;
}) {
  const host = createGithubHost({
    ...(deps.runGh ? { runGh: deps.runGh } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const hosts = createGitHosts([host]);
  const poller = createPrPoller({ services: deps.services, hosts, ...(deps.log ? { log: deps.log } : {}) });
  const ownClaims = createMergeClaims();
  const merges = createPrMerges({
    hosts,
    tasks: () => deps.services().tasks,
    links: () => deps.services().links,
    claims: () => deps.services().mergeClaims ?? ownClaims,
    refresh: (link, opts) => poller.reread(link, opts),
  });
  const actions = gitHostActions(hosts, merges);
  const issues = gitHostIssues(hosts);
  return {
    host,
    hosts,
    ...poller,
    ...merges,
    ...actions,
    ...issues,
    status: () => host.status(),
    checkStatus: () => host.checkStatus(),
    holdsTasks: (name: string) => hosts.holdsTasks(name),
  };
}
