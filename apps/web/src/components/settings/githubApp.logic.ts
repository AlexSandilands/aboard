import {
  GITHUB_APP_OUTCOMES,
  type GithubAppInstallation,
  type GithubAppOutcome,
  type GithubAppRepository,
  type GithubAppStatus,
  type GithubStatus,
  type GitHostStatus,
  gitHostDefinition,
} from "@repo/contracts";
import { gitHostAccountRow, gitHostDot, type GitHostRow, type IntegrationDot } from "./integrations.logic";

// GitHub in Settings (docs/features/cortex.md#github): the server's GitHub App and, on the user's own computer, its
// `gh`, and what each state of the two says.

/** The section's dot: the login in use, or what is wrong with the one that should be. */
export function githubDot(status: GithubStatus | undefined, now = Date.now()): IntegrationDot {
  if (!status) return { tone: "muted", label: "Checking" };
  if (status.app.state !== "none" || !status.gh) return githubAppDot(status.app);
  const dot = gitHostDot(status.gh, now);
  return dot.tone === "success" ? { ...dot, label: `Using ${gitHostDefinition(status.gh.kind).cli.name}` } : dot;
}

/** How the server reaches GitHub, in a few words: GitHub's line in the list. */
export function githubLine(status: GithubStatus | undefined): string {
  if (!status) return "Checking…";
  const { app, gh } = status;
  if (app.state === "connected") {
    const count = app.repositories.length;
    return `${count} ${count === 1 ? "repository" : "repositories"}, as ${app.app.name}`;
  }
  const account = gh?.accounts.find((a) => a.authenticated);
  if (account) return `As ${account.login}, through gh`;
  return gh?.authenticated ? "Through gh" : "Not connected";
}

/** This computer's `gh` where its rows are shown: while the server has one and no app takes its place. */
export const ghInUse = (status: GithubStatus | undefined): GitHostStatus | null =>
  status && status.app.state !== "connected" ? status.gh : null;

/**
 * Whether GitHub is set up, as the setup guide has it: a login that works. What an app is installed on is said beside it,
 * as an organisation's owner may have to do that later. Undefined while it isn't known.
 */
export function githubSetUp(status: GithubStatus | undefined): boolean | undefined {
  if (!status) return undefined;
  return status.app.state === "connected" || Boolean(status.gh?.authenticated);
}

/**
 * The rows of this computer's `gh` while it is the login in use: one for each host it is signed in to, else what it
 * takes to get there. The first is where a search for `gh` leads. `orApp`: the app is offered beside them.
 */
export function ghRows(
  gh: GitHostStatus,
  { now = Date.now(), orApp = true }: { now?: number; orApp?: boolean } = {},
): [GitHostRow, ...GitHostRow[]] {
  const { cli, label } = gitHostDefinition(gh.kind);
  const title = `${cli.label} (${cli.name})`;
  const instead = orApp ? `, or connect a ${label} App` : "";
  if (!gh.available) {
    return [
      {
        title,
        description: `Not installed on this computer, so pull requests can't be read or merged. Install it from cli.github.com and sign in with the command below${instead}.`,
        badge: { variant: "warning", text: "Not installed" },
        command: cli.loginCommand(),
      },
    ];
  }
  const [first, ...others] = gh.accounts.map((account) =>
    gitHostAccountRow(gh.kind, account, now, gh.accounts.length > 1),
  );
  if (first) return [first, ...others];
  // Signed in with no host listed is a gh too old to list them.
  return gh.authenticated
    ? [
        {
          title: `Using ${cli.name}`,
          description: "Signed in on this computer. Pull requests are read, reviewed and merged with its account.",
          badge: { variant: "success", text: "Signed in" },
          command: null,
        },
      ]
    : [
        {
          title,
          description: `Not signed in on this computer, so pull requests can't be read or merged. Sign in with the command below${instead}.`,
          badge: { variant: "warning", text: "Not signed in" },
          command: cli.loginCommand(),
        },
      ];
}

/**
 * What disconnecting the app does to the boards: `gh` takes over where it is signed in, else GitHub is out of reach. An
 * app is on github.com alone, so what `gh` has on another host says nothing here.
 */
export function disconnectEffect(gh: GitHostStatus | null): string {
  if (!gh) return "They stop reading and merging pull requests until it is connected again.";
  const { cli, site } = gitHostDefinition(gh.kind);
  const account = gh.accounts.find((a) => a.host === site);
  // Signed in with no host listed is a gh too old to list them.
  if (!gh.authenticated || (gh.accounts.length > 0 && !account?.authenticated)) {
    return `They stop reading and merging pull requests until ${cli.name} is signed in to ${site} on this computer (${cli.loginCommand()}) or an app is connected again.`;
  }
  return `They go on with this computer's ${cli.name}, so reviews and merges show as ${account?.login ?? "its account"} instead of the app.`;
}

/** The app's own state: connected with every repository reachable is ready; anything less warns. */
function githubAppDot(status: GithubAppStatus): IntegrationDot {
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
      return {
        tone: "success",
        text: "GitHub is connected. The repositories the app reaches are listed below. GitHub leaves its logo for you to add, below too.",
      };
    case "expired":
      return {
        tone: "error",
        text: "That took too long, so GitHub's answer expired. Connect again; delete the half-made app on GitHub if one is there.",
      };
    case "failed":
      return { tone: "error", text: "Connecting GitHub failed. Try again; the server's log says why." };
  }
}
