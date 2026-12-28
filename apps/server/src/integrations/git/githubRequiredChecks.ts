import type { PrSnapshot } from "@repo/contracts";
import { z } from "zod";
import { GithubApiError, type GithubApi, type GithubAt } from "./githubApi.ts";
import { repoPath } from "./githubCompare.ts";

// Which checks a branch requires, by name. GitHub lists a check on a commit only once it was created, so a job that
// waits for others isn't there until they finish: `isRequired` on the listed checks can't say one is missing.

const RulesJson = z.array(
  z
    .object({
      type: z.string(),
      parameters: z
        .object({ required_status_checks: z.array(z.object({ context: z.string() }).loose()).optional() })
        .loose()
        .nullish(),
    })
    .loose(),
);

const BranchJson = z.object({
  protection: z.object({ required_status_checks: z.object({ contexts: z.array(z.string()) }).nullish() }).nullish(),
});

/** How long a branch's answer is kept: the poll may ask every 20 seconds, and the rules change by hand. */
export const REQUIRED_CHECKS_TTL_MS = 5 * 60_000;
/** How long a failure is, so a repository whose rules can't be read isn't asked at every poll. */
export const REQUIRED_CHECKS_RETRY_MS = 60_000;
/** How long the last good answer stands in while GitHub can't be asked: as long as an allowance takes to reset. */
export const REQUIRED_CHECKS_LAST_MS = 60 * 60_000;

/**
 * Reads the checks a branch requires, by its rulesets and by classic branch protection. Anyone who can read the
 * repository can read both, so a failure is GitHub's, not "nothing is required": it is thrown.
 */
export function createGithubRequiredChecks(api: GithubApi, now: () => number = Date.now) {
  const kept = new Map<string, { until: number; names: Promise<string[]> }>();
  const good = new Map<string, { until: number; names: string[] }>();
  const keyOf = (host: string, repo: string, branch: string) => `${host}/${repo}`.toLowerCase() + `\n${branch}`;

  const read = async (at: GithubAt & { repo: string }, branch: string): Promise<string[]> => {
    const path = `/repos/${repoPath(at.repo)}`;
    const name = encodeURIComponent(branch);
    const [rawRules, rawBranch] = await Promise.all([
      api.rest(at, `${path}/rules/branches/${name}`),
      // Not GraphQL's `branchProtectionRule`, which is null without an error for anyone but an admin.
      api.rest(at, `${path}/branches/${name}`).catch((error: unknown) => {
        // A deleted branch has no protection; its rules answer with an empty list.
        if (error instanceof GithubApiError && error.kind === "not_found") return {};
        throw error;
      }),
    ]);
    const rules = RulesJson.safeParse(rawRules);
    const protectedBranch = BranchJson.safeParse(rawBranch);
    if (!rules.success || !protectedBranch.success) throw new Error("GitHub returned unexpected branch rules");
    return [
      ...new Set([
        ...rules.data.flatMap((r) =>
          r.type === "required_status_checks" ? (r.parameters?.required_status_checks ?? []).map((c) => c.context) : [],
        ),
        ...(protectedBranch.data.protection?.required_status_checks?.contexts ?? []),
      ]),
    ];
  };

  const requiredChecks = (host: string, repo: string, branch: string): Promise<string[]> => {
    const at = now();
    for (const [key, entry] of kept) if (entry.until <= at) kept.delete(key);
    const key = keyOf(host, repo, branch);
    const found = kept.get(key);
    if (found) return found.names;
    const entry = { until: at + REQUIRED_CHECKS_TTL_MS, names: read({ host, repo }, branch) };
    kept.set(key, entry);
    entry.names.then(
      (names) => good.set(key, { until: now() + REQUIRED_CHECKS_LAST_MS, names }),
      () => {
        entry.until = now() + REQUIRED_CHECKS_RETRY_MS;
      },
    );
    return entry.names;
  };

  /** The branch's last good answer, without a request, or null when there is none of the last hour. */
  const last = (host: string, repo: string, branch: string): string[] | null => {
    const at = now();
    for (const [key, entry] of good) if (entry.until <= at) good.delete(key);
    return good.get(keyOf(host, repo, branch))?.names ?? null;
  };
  return Object.assign(requiredChecks, { last });
}
export type ReadRequiredChecks = ReturnType<typeof createGithubRequiredChecks>;

/** The required checks that aren't among the `reported` ones, which GitHub's merge box shows as "Expected". */
export const missingChecks = (required: Iterable<string>, reported: Iterable<string>): string[] => {
  const seen = new Set(reported);
  return [...new Set(required)].filter((name) => !seen.has(name));
};

/**
 * Whether a required check that isn't listed could change the verdict: only then are the branch's rules worth reading.
 * GitHub answers `unknown` until it has worked the merge out, as it does just after another PR merged.
 */
export const mayMissRequired = (s: PrSnapshot): boolean =>
  s.state === "open" && s.checks === "passing" && (s.mergeState === "blocked" || s.mergeState === "unknown");

/**
 * The snapshot of a PR `mayMissRequired` is about, with `checks` pending while a required check hasn't reported.
 * `reported` is null when GitHub listed only some of the checks, `required` when the rules couldn't be read. Then other
 * checks still running are taken as what blocks the merge, if GitHub says it is blocked and no review is why.
 */
export function withMissingRequired(
  snapshot: PrSnapshot,
  reported: readonly string[] | null,
  required: readonly string[] | null,
): PrSnapshot {
  const missing =
    reported && required
      ? missingChecks(required, reported).length > 0
      : snapshot.mergeState === "blocked" &&
        (snapshot.optionalChecks?.pending ?? 0) > 0 &&
        snapshot.reviewDecision !== "review_required" &&
        snapshot.reviewDecision !== "changes_requested";
  return missing ? { ...snapshot, checks: "pending" } : snapshot;
}
