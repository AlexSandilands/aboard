import { describe, expect, it } from "vitest";
import { GhError, type RunGh } from "./gh.ts";
import { createGitHosts, gitHostIssues } from "./gitHosts.ts";
import { createGithubHost } from "./githubHost.ts";
import type { FetchFn } from "../t3/t3.ts";

/** gh signed in to github.com and ghe.example.com, handing out a token; `old`: without `--json`, so it can't say where. */
const runGh =
  (old = false): RunGh =>
  async (args) => {
    if (args[0] === "--version") return "gh version 2.96.0";
    if (args[0] === "auth" && args[1] === "status") {
      if (old && args.includes("--json")) throw new GhError("unknown flag: --json", false);
      const hosts = ["github.com", "ghe.example.com"];
      return JSON.stringify({
        hosts: Object.fromEntries(hosts.map((host) => [host, [{ state: "success", active: true, host, login: "me" }]])),
      });
    }
    if (args[0] === "auth" && args[1] === "token") return ["fake", "credential", args[3]].join("-");
    throw new GhError(`unexpected gh ${args.join(" ")}`, false);
  };

function issues(handler: (url: string) => Response, opts: { old?: boolean } = {}) {
  const urls: string[] = [];
  const fetch: FetchFn = async (url) => {
    urls.push(url);
    return handler(url);
  };
  const host = createGithubHost({ runGh: runGh(opts.old), fetch });
  return { urls, issues: gitHostIssues(createGitHosts([host])) };
}

describe("reading an issue to import", () => {
  it.each([
    { gh: "gh", old: false },
    { gh: "a gh too old to list its hosts", old: true },
  ])("sends no request, so no token, to a host $gh isn't signed in to", async ({ old }) => {
    const { urls, issues: read } = issues(() => Response.json({}), { old });
    const ref = { host: "github.attacker.example", repo: "a/b", number: 1 };
    await expect(read.getIssue(ref)).rejects.toThrow(
      "GitHub CLI (gh) is not signed in to github.attacker.example: run `gh auth login --hostname github.attacker.example`",
    );
    await expect(read.listSubIssues(ref)).rejects.toThrow(/not signed in to github\.attacker\.example/);
    expect(urls).toEqual([]);
  });
});

describe("reading a milestone to import", () => {
  const ref = { host: "github.com", repo: "acme/app", number: 7 };

  it("says which milestone failed, and sends nothing to a host gh isn't signed in to", async () => {
    const failing = issues(() => Response.json({ message: "Not Found" }, { status: 404 })).issues;
    await expect(failing.getMilestone(ref)).rejects.toThrow("Could not read acme/app milestone 7: Not Found");
    await expect(failing.listMilestoneIssues(ref)).rejects.toThrow(
      "Could not read the issues of acme/app milestone 7: Not Found",
    );
    const { urls, issues: read } = issues(() => Response.json({}));
    await expect(read.getMilestone({ ...ref, host: "github.attacker.example" })).rejects.toThrow(/not signed in/);
    expect(urls).toEqual([]);
  });
});
