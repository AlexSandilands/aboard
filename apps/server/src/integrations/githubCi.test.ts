import { describe, expect, it } from "vitest";
import { createGithubCi, stripLogTimestamps } from "./githubCi.ts";
import type { RestOptions } from "./githubApi.ts";

const REF = { host: "github.com", repo: "acme/app", number: 7 };

/** A GitHub that answers each path from `routes`, and records what was asked. */
function fakeApi(routes: Record<string, unknown>) {
  const asked: Array<{ path: string; opts?: RestOptions }> = [];
  return {
    asked,
    api: {
      async rest(_host: string, path: string, opts?: RestOptions) {
        asked.push(opts ? { path, opts } : { path });
        const key = Object.keys(routes).find((k) => path.startsWith(k));
        if (!key) throw new Error(`no route for ${path}`);
        return routes[key];
      },
    },
  };
}

describe("GitHub's CI reads", () => {
  it("lists the head's checks with their run and job, and other services' statuses", async () => {
    const { api } = fakeApi({
      "/repos/acme/app/commits/abc/check-runs": {
        check_runs: [
          {
            name: "test",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/acme/app/actions/runs/11/job/22",
            details_url: "https://github.com/acme/app/actions/runs/11/job/22",
          },
          {
            name: "lint",
            status: "in_progress",
            conclusion: null,
            html_url: null,
            details_url: "https://ci.example/1",
          },
        ],
      },
      "/repos/acme/app/commits/abc/status": {
        statuses: [
          { context: "deploy/preview", state: "pending", target_url: "https://vercel.example/1" },
          { context: "deploy/preview", state: "failure", target_url: "https://vercel.example/0" },
        ],
      },
    });
    expect(await createGithubCi(api).listChecks(REF, "abc")).toEqual([
      {
        name: "test",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/acme/app/actions/runs/11/job/22",
        runId: 11,
        jobId: 22,
      },
      { name: "lint", status: "in_progress", conclusion: null, url: "https://ci.example/1", runId: null, jobId: null },
      {
        name: "deploy/preview",
        status: "in_progress",
        conclusion: null,
        url: "https://vercel.example/1",
        runId: null,
        jobId: null,
      },
    ]);
  });

  it("reads a run with its jobs' failed steps", async () => {
    const { api } = fakeApi({
      "/repos/acme/app/actions/runs/11/jobs": {
        jobs: [
          {
            id: 22,
            name: "test",
            status: "completed",
            conclusion: "failure",
            steps: [
              { name: "Checkout", conclusion: "success" },
              { name: "Run tests", conclusion: "failure" },
            ],
          },
        ],
      },
      "/repos/acme/app/actions/runs/11": {
        id: 11,
        name: "CI",
        html_url: "https://github.com/acme/app/actions/runs/11",
        status: "completed",
        conclusion: "failure",
        run_attempt: 2,
        head_sha: "abc",
        head_branch: "feat/x",
        event: "pull_request",
      },
    });
    expect(await createGithubCi(api).getCiRun("github.com", "acme/app", 11)).toEqual({
      id: 11,
      name: "CI",
      url: "https://github.com/acme/app/actions/runs/11",
      status: "completed",
      conclusion: "failure",
      attempt: 2,
      headSha: "abc",
      headBranch: "feat/x",
      event: "pull_request",
      jobs: [{ id: 22, name: "test", status: "completed", conclusion: "failure", failedSteps: ["Run tests"] }],
    });
  });

  it("reads a job's log as text without its timestamps, and reruns with a POST", async () => {
    const { api, asked } = fakeApi({
      "/repos/acme/app/actions/jobs/22/logs":
        "2026-01-02T03:04:05.1234567Z ##[group]Run tests\n2026-01-02T03:04:06.0000000Z FAIL x",
      "/repos/acme/app/actions/runs/11/rerun-failed-jobs": "",
    });
    const ci = createGithubCi(api);
    expect(await ci.getJobLog("github.com", "acme/app", 22)).toBe("##[group]Run tests\nFAIL x");
    await ci.rerunFailedJobs("github.com", "acme/app", 11);
    expect(asked).toEqual([
      { path: "/repos/acme/app/actions/jobs/22/logs", opts: { text: true } },
      { path: "/repos/acme/app/actions/runs/11/rerun-failed-jobs", opts: { method: "POST", text: true } },
    ]);
    expect(stripLogTimestamps("no stamp here")).toBe("no stamp here");
  });
});
