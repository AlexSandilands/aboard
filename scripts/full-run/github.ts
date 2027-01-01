import { execFileSync } from "node:child_process";

/** The commit status that says how a commit's full run went. A release is built only from a commit where it is green. */
export const STATUS = "full run";

function api(path: string, body?: unknown): string {
  return execFileSync("gh", ["api", `repos/{owner}/{repo}/${path}`, ...(body ? ["--input", "-"] : [])], {
    encoding: "utf8",
    input: body ? JSON.stringify(body) : undefined,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

interface Status {
  context: string;
  state: string;
  creator: { login: string } | null;
}

/** Whether the newest full-run status of a commit is green. Only the workflow's own status counts. */
export function isGreen(statuses: Status[]): boolean {
  // GitHub gives them newest first.
  const newest = statuses.find(
    ({ context, creator }) => context === STATUS && creator?.login === "github-actions[bot]",
  );
  return newest?.state === "success";
}

export const hasGreenStatus = (commit: string): boolean =>
  isGreen(JSON.parse(api(`commits/${commit}/statuses?per_page=100`)) as Status[]);

export function setStatus(commit: string, ok: boolean, description: string, url: string): void {
  // GitHub refuses a description over 140 characters.
  const body = {
    context: STATUS,
    state: ok ? "success" : "failure",
    description: description.slice(0, 140),
    target_url: url,
  };
  api(`statuses/${commit}`, body);
}
