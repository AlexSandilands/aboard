import type { PrRef } from "@repo/contracts";
import { z } from "zod";
import type { HostPrChanges, HostPrFile } from "./gitHost.ts";
import { GithubApiError, type GithubApi } from "./githubApi.ts";

// GitHub's compare endpoint: what changed between two commits, and so what changed in a pull request between two heads.

/** A changed file, as GitHub's REST lists it for a pull request and for a compare. */
export const GithubFileJson = z
  .object({
    filename: z.string(),
    previous_filename: z.string().optional(),
    status: z.string(),
    additions: z.number(),
    deletions: z.number(),
    patch: z.string().optional(),
  })
  .loose();

const FILE_STATUSES = new Set<HostPrFile["status"]>([
  "added",
  "modified",
  "removed",
  "renamed",
  "copied",
  "changed",
  "unchanged",
]);

export const toHostFile = (f: z.infer<typeof GithubFileJson>): HostPrFile => ({
  path: f.filename,
  previousPath: f.previous_filename ?? null,
  status: FILE_STATUSES.has(f.status as HostPrFile["status"]) ? (f.status as HostPrFile["status"]) : "changed",
  additions: f.additions,
  deletions: f.deletions,
  patch: f.patch ?? null,
});

const CompareJson = z
  .object({
    status: z.string(),
    merge_base_commit: z.object({ sha: z.string() }).loose().optional(),
    files: z
      .array(
        z
          .object({ filename: z.string(), previous_filename: z.string().optional(), patch: z.string().optional() })
          .loose(),
      )
      .optional(),
  })
  .loose();
export type GithubCompare = z.infer<typeof CompareJson>;

/** A patch with its hunk headers' line numbers dropped, so the same change on a moved base compares equal. */
export const normalizePatch = (patch: string): string => patch.replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm, "@@");

/** GitHub serves at most 300 files in a compare; past that it can't tell. */
export const COMPARE_FILE_LIMIT = 300;

export const repoPath = (repo: string): string =>
  repo
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");

/** What changed from where `head` forked off `base` to `head`. */
export async function compareCommits(
  api: Pick<GithubApi, "rest">,
  at: { host: string; repo: string },
  base: string,
  head: string,
): Promise<GithubCompare> {
  const raw = await api.rest(
    { host: at.host, repo: at.repo },
    `/repos/${repoPath(at.repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
  );
  const parsed = CompareJson.safeParse(raw);
  if (!parsed.success) throw new Error("GitHub returned an unexpected compare shape");
  return parsed.data;
}

const atLimit = (c: GithubCompare): boolean => (c.files ?? []).length >= COMPARE_FILE_LIMIT;

/** Each file of a compare with its change, by path; null for a change GitHub serves no patch for, which equals none. */
const changesByPath = (c: GithubCompare): Map<string, string | null> =>
  new Map(
    (c.files ?? []).map((f) => [
      f.filename,
      f.patch === undefined ? null : `${f.previous_filename ?? ""}\n${normalizePatch(f.patch)}`,
    ]),
  );

/**
 * The files of a pull request that changed from `since`, an earlier head of it, to `head`, each with its diff between
 * the two. A file whose change against the base branch is the same at both only moved with the base, so it is left out.
 */
export async function changesSince(
  api: Pick<GithubApi, "rest">,
  ref: PrRef,
  since: string,
  head: string,
  baseRef: string,
): Promise<HostPrChanges> {
  let delta: GithubCompare;
  try {
    delta = await compareCommits(api, ref, since, head);
  } catch (error) {
    if (!(error instanceof GithubApiError) || error.kind !== "not_found") throw error;
    return { ok: false, reason: "that commit is gone from GitHub (the branch was force-pushed)" };
  }
  if (delta.status !== "ahead" && delta.status !== "identical") {
    return { ok: false, reason: "the branch was rewritten since (a force-push), so that commit isn't in it any more" };
  }
  const [before, after] = await Promise.all([
    compareCommits(api, ref, baseRef, since),
    compareCommits(api, ref, baseRef, head),
  ]);
  if ([delta, before, after].some(atLimit)) {
    return { ok: false, reason: `GitHub compares at most ${COMPARE_FILE_LIMIT} files, and there are more` };
  }
  const parsed = z.array(GithubFileJson).safeParse(delta.files ?? []);
  if (!parsed.success) throw new Error("GitHub returned an unexpected compare shape");
  const was = changesByPath(before);
  const is = changesByPath(after);
  const same = (path: string): boolean => was.get(path) === is.get(path) && was.get(path) !== null;
  const changed = parsed.data.filter(
    (f) => !same(f.filename) || (f.previous_filename !== undefined && !same(f.previous_filename)),
  );
  return {
    ok: true,
    files: changed.map(toHostFile),
    baseOnly: parsed.data.length - changed.length,
    baseMerged: before.merge_base_commit?.sha !== after.merge_base_commit?.sha,
  };
}
