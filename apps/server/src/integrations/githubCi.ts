import { z } from "zod";
import type { GitHostCi, HostCheck } from "./gitHost.ts";
import type { GithubApi } from "./githubApi.ts";

// GitHub's CI for Orchestrate's run tools: check runs and commit statuses on a PR's head, GitHub Actions workflow runs
// with their jobs and logs, and rerunning a run's failed jobs. REST with the user's gh token (ADR 0006), like the
// other reads (githubReads.ts); the rerun is the one write, made only after the board's checks (mcp/runTools.ts).

const CheckRunJson = z
  .object({
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable().optional(),
    html_url: z.string().nullable().optional(),
    details_url: z.string().nullable().optional(),
  })
  .loose();

const StatusJson = z
  .object({
    context: z.string(),
    state: z.string(),
    target_url: z.string().nullable().optional(),
  })
  .loose();

const RunJson = z
  .object({
    id: z.number(),
    name: z.string().nullable().optional(),
    html_url: z.string(),
    status: z.string().nullable().optional(),
    conclusion: z.string().nullable().optional(),
    run_attempt: z.number().optional(),
    head_sha: z.string(),
    head_branch: z.string().nullable().optional(),
    event: z.string().optional(),
  })
  .loose();

const JobJson = z
  .object({
    id: z.number(),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable().optional(),
    steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable().optional() }).loose()).optional(),
  })
  .loose();

const repoPath = (repo: string) =>
  repo
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`GitHub's answer for ${what} wasn't in the expected shape`);
  return parsed.data;
}

/** An Actions job's page, `…/actions/runs/<run>/job/<job>`: the run and job a check run belongs to. */
const ACTIONS_JOB = /\/actions\/runs\/(\d+)\/job\/(\d+)/;

const checkStatus = (status: string): HostCheck["status"] =>
  status === "completed" ? "completed" : status === "in_progress" ? "in_progress" : "queued";

/** A commit status's state as a check's status and conclusion. */
const fromState = (state: string): Pick<HostCheck, "status" | "conclusion"> =>
  state === "pending" ? { status: "in_progress", conclusion: null } : { status: "completed", conclusion: state };

/**
 * Each line of an Actions log starts with the time it was written (`2026-01-02T03:04:05.1234567Z `), which only
 * costs an agent's reading; the log is otherwise as the job printed it.
 */
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
export const stripLogTimestamps = (log: string): string =>
  log
    .split(/\r?\n/)
    .map((line) => line.replace(TIMESTAMP, ""))
    .join("\n");

/** GitHub serves at most 100 items a page; a head with more checks than that is read no further. */
const PER_PAGE = 100;

export function createGithubCi(api: Pick<GithubApi, "rest">): GitHostCi {
  return {
    async listChecks(ref, headSha) {
      const base = `/repos/${repoPath(ref.repo)}/commits/${encodeURIComponent(headSha)}`;
      const [runs, statuses] = await Promise.all([
        api.rest(ref, `${base}/check-runs?filter=latest&per_page=${PER_PAGE}`),
        api.rest(ref, `${base}/status?per_page=${PER_PAGE}`),
      ]);
      const checkRuns = parse(z.object({ check_runs: z.array(CheckRunJson) }).loose(), runs, "the checks");
      const combined = parse(z.object({ statuses: z.array(StatusJson) }).loose(), statuses, "the statuses");
      const out: HostCheck[] = checkRuns.check_runs.map((c) => {
        const job = ACTIONS_JOB.exec(c.details_url ?? c.html_url ?? "");
        return {
          name: c.name,
          status: checkStatus(c.status),
          conclusion: c.conclusion ?? null,
          url: c.html_url ?? c.details_url ?? null,
          runId: job ? Number(job[1]) : null,
          jobId: job ? Number(job[2]) : null,
        };
      });
      // The combined status lists the newest of each context first.
      const seen = new Set<string>();
      for (const s of combined.statuses) {
        if (seen.has(s.context)) continue;
        seen.add(s.context);
        out.push({ name: s.context, ...fromState(s.state), url: s.target_url ?? null, runId: null, jobId: null });
      }
      return out;
    },

    async getCiRun(host, repo, runId) {
      const base = `/repos/${repoPath(repo)}/actions/runs/${runId}`;
      const [rawRun, rawJobs] = await Promise.all([
        api.rest({ host, repo }, base),
        api.rest({ host, repo }, `${base}/jobs?filter=latest&per_page=${PER_PAGE}`),
      ]);
      const run = parse(RunJson, rawRun, "the CI run");
      const jobs = parse(z.object({ jobs: z.array(JobJson) }).loose(), rawJobs, "the CI run's jobs").jobs;
      return {
        id: run.id,
        name: run.name ?? `run ${run.id}`,
        url: run.html_url,
        status: run.status ?? "unknown",
        conclusion: run.conclusion ?? null,
        attempt: run.run_attempt ?? 1,
        headSha: run.head_sha,
        headBranch: run.head_branch ?? null,
        event: run.event ?? "unknown",
        jobs: jobs.map((j) => ({
          id: j.id,
          name: j.name,
          status: j.status,
          conclusion: j.conclusion ?? null,
          failedSteps: (j.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name),
        })),
      };
    },

    async getJobLog(host, repo, jobId) {
      const log = await api.rest({ host, repo }, `/repos/${repoPath(repo)}/actions/jobs/${jobId}/logs`, { text: true });
      return stripLogTimestamps(String(log));
    },

    async rerunFailedJobs(host, repo, runId) {
      await api.rest({ host, repo }, `/repos/${repoPath(repo)}/actions/runs/${runId}/rerun-failed-jobs`, {
        method: "POST",
        text: true,
      });
    },
  };
}
