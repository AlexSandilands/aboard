import {
  GITHUB_APP_OUTCOMES,
  type GithubAppInstallation,
  type GithubAppOutcome,
  type GithubAppRepository,
  type GithubAppStart,
  type GithubAppStatus,
} from "@repo/contracts";
import type { IntegrationDot } from "./integrations.logic";

// A cloud server's GitHub App in Settings (docs/features/cortex.md#github): what each state says.

/** The section's dot: connected with every repository reachable is ready; anything less warns. */
export function githubAppDot(status: GithubAppStatus | undefined): IntegrationDot {
  if (!status) return { tone: "muted", label: "Checking" };
  if (status.state === "none") return { tone: "warning", label: "Not connected" };
  if (status.state === "unreadable") return { tone: "warning", label: "Connect again" };
  if (status.error) return { tone: "warning", label: "Couldn't read the app" };
  if (status.repositories.some((r) => r.state !== "ok")) return { tone: "warning", label: "Not on every repository" };
  return { tone: "success", label: "Connected" };
}

/** "Installed on acme (all repositories) and alex (2 chosen)", or that it is installed nowhere yet. */
export function installedOnText(installations: readonly GithubAppInstallation[]): string {
  if (installations.length === 0) return "Not installed on any account yet: install it to reach repositories.";
  const each = installations.map(
    (i) => `${i.account} (${i.repositorySelection === "all" ? "all repositories" : "chosen repositories"})`,
  );
  const list = each.length > 1 ? `${each.slice(0, -1).join(", ")} and ${each.at(-1)}` : each[0];
  return `Installed on ${list}.`;
}

export interface GithubRepositoryRow {
  description: string;
  badge: { variant: "success" | "warning" | "info"; text: string };
  /** Offer to install the app there. */
  install: boolean;
}

/** One of the board's repositories as the app reaches it. */
export function githubRepositoryRow(repo: GithubAppRepository): GithubRepositoryRow {
  if (repo.state === "not_installed") {
    return {
      description: "The app isn't installed here, so this board can't read or merge its pull requests.",
      badge: { variant: "warning", text: "Not installed" },
      install: true,
    };
  }
  if (repo.state === "error") {
    return {
      description: repo.message ?? "GitHub couldn't be asked about this repository.",
      badge: { variant: "warning", text: "Error" },
      install: false,
    };
  }
  return repo.canMerge
    ? {
        description: "Reads and merges pull requests.",
        badge: { variant: "success", text: "Can merge" },
        install: false,
      }
    : {
        description:
          "Reads pull requests, but wasn't granted what merging needs: contents and pull requests, to write.",
        badge: { variant: "info", text: "Read only" },
        install: false,
      };
}

/** What GitHub's return to Settings (`?github=`) says, once. */
export function githubOutcome(search: string): GithubAppOutcome | null {
  const value = new URLSearchParams(search).get("github");
  return GITHUB_APP_OUTCOMES.find((o) => o === value) ?? null;
}

export function githubOutcomeNote(outcome: GithubAppOutcome): { tone: "success" | "error"; text: string } {
  switch (outcome) {
    case "connected":
    case "installed":
      return { tone: "success", text: "GitHub is connected. Which repositories the app reaches is listed below." };
    case "expired":
      return {
        tone: "error",
        text: "That took too long, so GitHub's answer expired. Connect again; delete the half-made app on GitHub if one is there.",
      };
    case "failed":
      return { tone: "error", text: "Connecting GitHub failed. Try again; the server's log says why." };
  }
}

/**
 * Sends the browser to GitHub with the app's manifest: a form posted to `action` (which carries the one-time state),
 * as GitHub's manifest flow asks. Not a fetch: the user signs in and confirms there.
 */
export function postManifest(start: GithubAppStart, doc: Document): void {
  const form = doc.createElement("form");
  form.method = "post";
  form.action = start.action;
  const field = doc.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = start.manifest;
  form.append(field);
  doc.body.append(form);
  form.submit();
}
