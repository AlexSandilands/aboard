import { z } from "zod";
import type { GraphqlError } from "./githubApi.ts";

// Whether a repository has no CI at all, so a PR without checks has none to wait for (PrSnapshot.noCi). GitHub reports
// no checks for a moment after a push, before the workflows register, and never says whether any will come; this looks
// for every sign of CI instead. Anything unknown counts as a sign, since a wrong "no CI" merges a PR untested.

/** How many of the newest other PRs, and of the default branch's newest commits, are looked at for checks. */
const HISTORY = 10;

const WORKFLOWS = 'workflows: file(path: ".github/workflows") { type }';
const REPORTED = "checkSuites(first: 1) { totalCount } statusCheckRollup { state }";

/**
 * One document for a batch of a repository's PRs: its history once, and each PR's head and base under the alias the
 * poll gives it (`pr0`, `pr1`, …).
 */
export function noCiQuery(numbers: readonly number[]): { query: string; variables: Record<string, unknown> } {
  const declarations = ["$owner: String!", "$name: String!", ...numbers.map((_, i) => `$n${i}: Int!`)];
  const prs = numbers.map(
    (_, i) => `    pr${i}: pullRequest(number: $n${i}) {
      baseRef { target { ... on Commit { ${WORKFLOWS} } } }
      commits(last: 1) { nodes { commit { oid ${WORKFLOWS} ${REPORTED} } } }
    }`,
  );
  return {
    query: `query RepositoryCi(${declarations.join(", ")}) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { ... on Commit {
      ${WORKFLOWS}
      history(first: ${HISTORY}) { nodes { ${REPORTED} } }
    } } }
    recent: pullRequests(last: ${HISTORY + 1}) { nodes { number commits(last: 1) { nodes { commit { ${REPORTED} } } } } }
${prs.join("\n")}
  }
}`,
    variables: Object.fromEntries(numbers.map((n, i) => [`n${i}`, n])),
  };
}

// Every field is required, and nullable only where GitHub's null has a meaning: a missing one fails the parse, which
// is "not known".
const Reported = z.object({
  checkSuites: z.object({ totalCount: z.number() }),
  statusCheckRollup: z.object({ state: z.string() }).nullable(),
});
const Workflows = z.object({ workflows: z.unknown() });
const lastCommit = <T extends z.ZodType>(commit: T) => z.object({ nodes: z.tuple([z.object({ commit })]) });

const History = z.object({
  defaultBranchRef: z.object({ target: Workflows.extend({ history: z.object({ nodes: z.array(Reported).min(1) }) }) }),
  recent: z.object({ nodes: z.array(z.object({ number: z.number(), commits: lastCommit(Reported) })) }),
});
const Pr = z.object({
  baseRef: z.object({ target: Workflows }),
  commits: lastCommit(Reported.extend({ ...Workflows.shape, oid: z.string() })),
});

const reported = (c: z.infer<typeof Reported>): boolean => c.checkSuites.totalCount > 0 || c.statusCheckRollup !== null;

/**
 * Whether the PR read under `alias` is in a repository with no CI, from the answer to `noCiQuery`. All of it must hold:
 * - no `.github/workflows` at the PR's head, its base's tip or the default branch's tip, so a first workflow counts
 *   from the moment it is added, by the PR itself included;
 * - no check suite or status on the head commit, which is still `headOid`;
 * - none on the newest other PRs or default-branch commits either, with at least one other PR to judge by: CI from
 *   another app has no workflow file, but leaves these.
 */
export function hasNoCi(
  answer: { data: unknown; errors: readonly GraphqlError[] },
  alias: string,
  pr: { number: number; headOid: string | null | undefined },
): boolean {
  const { data, errors } = answer;
  // `file` answers a path that isn't there with a NOT_FOUND error of its own: that, and not a bare null, is how a
  // commit is known to have no workflows.
  const absent = new Set<string>();
  for (const error of errors) {
    const path = error.path?.join(".") ?? "";
    if (error.type === "NOT_FOUND" && path.endsWith(".workflows")) absent.add(path);
    // Another failure may have left a null that reads as "none". Only another PR's own doesn't concern this one.
    else if (!/^repository\.pr\d+(?:\.|$)/.test(path) || path.split(".")[1] === alias) return false;
  }
  const repository = (data as { repository?: Record<string, unknown> | null } | null)?.repository;
  const history = History.safeParse(repository);
  const own = Pr.safeParse(repository?.[alias]);
  if (!history.success || !own.success) return false;

  const noWorkflows = [
    "repository.defaultBranchRef.target.workflows",
    `repository.${alias}.baseRef.target.workflows`,
    `repository.${alias}.commits.nodes.0.commit.workflows`,
  ].every((path) => absent.has(path));
  const head = own.data.commits.nodes[0].commit;
  const others = history.data.recent.nodes.filter((p) => p.number !== pr.number).slice(-HISTORY);
  return (
    noWorkflows &&
    head.oid === pr.headOid &&
    !reported(head) &&
    others.length > 0 &&
    !others.some((p) => reported(p.commits.nodes[0].commit)) &&
    !history.data.defaultBranchRef.target.history.nodes.some(reported)
  );
}
