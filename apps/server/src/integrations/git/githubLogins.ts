import { GITHUB_HOST, type GitHostStatus } from "@repo/contracts";
import { isOwnComputer } from "../../config.ts";
import type { Logger } from "../util.ts";
import { defaultRunGh, type RunGh } from "./gh.ts";
import { createGhTokens, ghRefused, type GithubApiLogin } from "./githubApi.ts";
import { githubAppLogin, type GithubApp } from "./githubApp.ts";
import { createGithubRateLimits, type GithubRateLimits } from "./githubRateLimits.ts";
import { NO_OWN_LOGINS, type OwnLogins } from "./githubSnapshot.ts";
import { createGhStatus, GH_LOOK_AGAIN_MS, type GhStatus } from "./githubStatus.ts";

// Whose login GitHub is reached with (ADR 0049): the token `gh` holds on this computer (ADR 0006), or the server's own
// GitHub App (ADR 0034). A Cortex on the user's computer has both and may change between them while it runs, so nothing
// here is read once at start: the host asks for the login in use at every call.

/** One login, with everything that depends on whose it is. */
export interface GithubLogin extends GithubApiLogin {
  kind: "gh" | "app";
  /** What GitHub said of this login's limits: another login's are its own. */
  rateLimits: GithubRateLimits;
  /** Whether it is signed in, and to which hosts. */
  status: GhStatus;
  /** Why there is no login at all, with what to do: `gh` isn't installed. */
  unavailable: (status: GitHostStatus) => string;
  /** What to do about a host it isn't signed in to. */
  notSignedIn: (host: string) => string;
  /**
   * Whether it may merge in the repository, for a login GitHub's `viewerPermission` can't be relied on for (an app's);
   * null when that can't be told now. Left out for `gh`, whose account the snapshot's `canMerge` is about.
   */
  canMerge?: (repo: string) => Promise<boolean | null>;
  /** Logins whose comments count as the board's own beside its own (githubSnapshot.ts). */
  ownLogins: () => OwnLogins;
}

/**
 * This computer's `gh`. `status` is the caller's, so it is kept while another login is in use. `orConnect` adds the other
 * way to reach GitHub to what it says when `gh` can't: connecting an app, which a runner doesn't have.
 */
function createGhLogin(deps: {
  runGh: RunGh;
  status: GhStatus;
  log?: Logger;
  orConnect?: boolean;
  ownLogins?: () => OwnLogins;
}): GithubLogin {
  const or = deps.orConnect ? ", or connect a GitHub App in Settings, under GitHub" : "";
  return {
    kind: "gh",
    tokens: createGhTokens({ runGh: deps.runGh }),
    rateLimits: createGithubRateLimits(deps.log ? { log: deps.log } : {}),
    status: deps.status,
    refusedMessage: (host) => `${ghRefused(host)}${or}`,
    unavailable: () =>
      deps.orConnect
        ? `GitHub CLI (gh) is not installed on this computer: install it and run \`${GITHUB_HOST.cli.loginCommand()}\`${or}`
        : "GitHub CLI (gh) is not installed",
    notSignedIn: (host) =>
      `GitHub CLI (gh) is not signed in to ${host}: run \`${GITHUB_HOST.cli.loginCommand(host)}\`${or}`,
    ownLogins: deps.ownLogins ?? (() => NO_OWN_LOGINS),
  };
}

/** Who `gh` is signed in as on each host, as last read. A `gh` too old to list its accounts says nothing. */
const accountsOf = (gh: GhStatus): string => JSON.stringify(gh.signedInHosts().map(({ host, login }) => [host, login]));

/**
 * The login `make` makes, made again once `whose` names another: a token or a used-up limit from before the change never
 * outlives it, one still being read included.
 */
function madeFor(whose: () => string, make: () => GithubLogin): () => GithubLogin {
  let last: { whose: string; login: GithubLogin } | null = null;
  return () => {
    const now = whose();
    if (last?.whose !== now) last = { whose: now, login: make() };
    return last.login;
  };
}

/** `createGhLogin` for the account `gh` is signed in as, asked for at each call: `gh auth switch` changes it. */
export const createGhLogins = (deps: Parameters<typeof createGhLogin>[0]): (() => GithubLogin) =>
  madeFor(
    () => accountsOf(deps.status),
    () => createGhLogin(deps),
  );

/** How a Cortex reaches GitHub. */
export interface GithubLogins {
  /**
   * The login in use now: the app's while one is connected, else this computer's `gh`, else (no `gh` here) the app's,
   * which says to connect one. It is another login once the app, or the account `gh` was last seen signed in as, changes.
   */
  inUse: () => GithubLogin;
  /** Who this computer's `gh` is signed in as, read while an app is in use too; null where the server has no `gh`. */
  gh: GhStatus | null;
  /** Reads that `gh` again, unless it was just read; whether it now says something else of being signed in. */
  lookAgain: () => Promise<boolean>;
}

/** What a runner, or a Cortex on the user's own computer, reads of the `gh` there; null anywhere else, where none is run. */
export const ownGhStatus = (
  config: Parameters<typeof isOwnComputer>[0],
  runGh: RunGh = defaultRunGh,
): GhStatus | null => (config.role === "runner" || isOwnComputer(config) ? createGhStatus(runGh) : null);

/**
 * `gh`: `ownGhStatus`, one for every board of the server (`BoardScope.gitLogins`). Each board has its own tokens and
 * limits, and drops them once any of them has seen another account.
 */
export function createGithubLogins(deps: {
  app: GithubApp;
  gh: GhStatus | null;
  runGh?: RunGh;
  log?: Logger;
}): GithubLogins {
  const { app, gh } = deps;
  const log = deps.log ? { log: deps.log } : {};
  const runGh = deps.runGh ?? defaultRunGh;
  return {
    gh,
    lookAgain: async () => {
      if (!gh) return false;
      const said = ({ authenticated, error }: GitHostStatus) => JSON.stringify([authenticated, error]);
      const before = said(gh.current());
      return said(await gh.ensure(GH_LOOK_AGAIN_MS)) !== before;
    },
    inUse: madeFor(
      () => {
        // Another app has another bot. One that can't be read has none, and is as good as disconnected.
        const bot = app.botLogin();
        return bot === null && gh ? `gh ${accountsOf(gh)}` : `app ${bot}`;
      },
      () => {
        if (app.botLogin() === null && gh) {
          return createGhLogin({
            runGh,
            status: gh,
            orConnect: true,
            ownLogins: () => ({ users: new Set(), bots: new Set(app.bots()) }),
            ...log,
          });
        }
        app.keepBot();
        return githubAppLogin(app, log);
      },
    ),
  };
}
