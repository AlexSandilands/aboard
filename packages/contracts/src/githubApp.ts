import { z } from "zod";
import { GitHostStatus } from "./gitHosts.ts";

// How Cortex reaches GitHub (docs/features/cortex.md#github), as Settings shows it: its own GitHub App (ADR 0034), never
// the app's key, and the `gh` of the user's own computer (ADR 0049).

/** One of the board's projects' repositories, as the app reaches it. */
export const GithubAppRepository = z.object({
  /** `owner/name`. */
  repository: z.string(),
  /**
   * `ok`: installed there, and tokens come; `not_installed`: the app isn't installed on it (or not on that repository
   * of the account); `error`: GitHub couldn't be asked, `message` says why.
   */
  state: z.enum(["ok", "not_installed", "error"]),
  /** The app was granted what a merge needs there: contents and pull requests, both to write. */
  canMerge: z.boolean(),
  message: z.string().nullable(),
});
export type GithubAppRepository = z.infer<typeof GithubAppRepository>;

export const GithubAppInstallation = z.object({
  /** The account it is installed on. */
  account: z.string(),
  /** `all` of the account's repositories, or only those `selected`. */
  repositorySelection: z.enum(["all", "selected"]),
  /** Where the owner picks its repositories on GitHub. */
  settingsUrl: z.string(),
});
export type GithubAppInstallation = z.infer<typeof GithubAppInstallation>;

export const GithubAppStatus = z.discriminatedUnion("state", [
  /** Nothing connected yet. */
  z.object({ state: z.literal("none") }),
  /** It was sealed with another cookie secret, so it is as good as gone: connect again. */
  z.object({ state: z.literal("unreadable") }),
  z.object({
    state: z.literal("connected"),
    app: z.object({
      slug: z.string(),
      name: z.string(),
      /** The account that owns the app. */
      owner: z.string(),
      /** The app's page on GitHub. */
      htmlUrl: z.string(),
      /** Where it is installed on another account or more repositories. */
      installUrl: z.string(),
      /** Its settings on GitHub, where it is deleted. */
      settingsUrl: z.string(),
    }),
    installations: z.array(GithubAppInstallation),
    /** This board's projects' repositories, each as the app reaches it. */
    repositories: z.array(GithubAppRepository),
    /** Why the app couldn't be read from GitHub at all, as a sentence to show, or null. */
    error: z.string().nullable(),
  }),
]);
export type GithubAppStatus = z.infer<typeof GithubAppStatus>;

/** What `GET /api/github-app` answers: both logins the server can have. A connected app is the one in use. */
export const GithubStatus = z.object({
  app: GithubAppStatus,
  /** The `gh` on this computer, read as it is asked for; null where the server never runs it (in the cloud). */
  gh: GitHostStatus.nullable(),
});
export type GithubStatus = z.infer<typeof GithubStatus>;

/** Where GitHub's return lands the browser: Settings, with what happened in `?github=`. */
export const GITHUB_APP_OUTCOMES = ["connected", "installed", "expired", "failed"] as const;
export type GithubAppOutcome = (typeof GITHUB_APP_OUTCOMES)[number];

/** Where Cortex's GitHub login is read, and its GitHub App connected and disconnected; owner-only. */
export const GITHUB_APP_PATH = "/api/github-app";

/**
 * The server's page that sends the owner to GitHub to make the app, with one button. A link opens it, so the desktop
 * app can hand it to the owner's browser, where the form is posted (ADR 0049).
 */
export const GITHUB_APP_CONNECT_PATH = `${GITHUB_APP_PATH}/connect`;
