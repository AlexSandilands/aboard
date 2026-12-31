import {
  BRAND,
  type GitHostStatus,
  type GithubAppRepository,
  type GithubAppStatus,
  type Project,
} from "@repo/contracts";
import { createHash, createSign, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import type { GithubBotsService } from "../../services/access/githubBots.ts";
import type { SecretsService } from "../../services/access/secrets.ts";
import type { Services } from "../../services/types.ts";
import { classifyRestResponse, GithubApiError, type GithubTokens } from "./githubApi.ts";
import type { GithubLogin } from "./githubLogins.ts";
import { createGithubRateLimits } from "./githubRateLimits.ts";
import type { GhStatus } from "./githubStatus.ts";
import type { FetchFn } from "../t3/t3.ts";
import { messageOf, type Logger } from "../util.ts";

// A cloud server's GitHub App (ADR 0034, docs/features/cortex.md#github). The owner makes it with GitHub's manifest flow
// and installs it on the repositories they choose; the server keeps its id and private key sealed in `server.sqlite`, so
// every board on it shares one connection. Each board asks for tokens that open one of its own projects' repositories
// and nothing else. The key never leaves this file but to sign a request to GitHub.

/** The only host an app made by this flow is on. */
export const GITHUB_APP_HOST = "github.com";
const API = "https://api.github.com";
/** Where the owner makes, installs and deletes the app. */
export const GITHUB_APP_WEB = "https://github.com";

/** Where the app's id and key are kept, in the server's secrets (services/access/secrets.ts). */
export const GITHUB_APP_SECRET = "github-app";
/** The state the browser was sent to GitHub with, while it is out there. */
export const GITHUB_APP_STATE_SECRET = "github-app-state";
/** Where the browser goes on once it is back, when that isn't Settings. */
export const GITHUB_APP_BACK_SECRET = "github-app-back";

/** What the board does on GitHub, and nothing more (docs/features/cortex.md#github). */
export const GITHUB_APP_PERMISSIONS = {
  // Reading, commenting on, reviewing and merging pull requests, and opening an epic's.
  pull_requests: "write",
  // A merge writes the base branch; branch rules are read here too.
  contents: "write",
  checks: "read",
  statuses: "read",
  // Reading a run's log, and running failed jobs again.
  actions: "write",
  // Importing issues and milestones, and commenting on a pull request's conversation.
  issues: "write",
  metadata: "read",
} as const;

/** How long the owner has on GitHub's page before the state runs out. */
export const STATE_TTL_MS = 10 * 60_000;
/** How long where to go on is kept: the owner chooses the app's repositories after the state is used. */
const BACK_TTL_MS = 60 * 60_000;
/** A token is asked for again this long before GitHub's hour ends. */
export const TOKEN_MARGIN_MS = 5 * 60_000;
/** How long which installation a repository is in is remembered. Not long: an app installed or removed shows soon. */
const INSTALLATION_TTL_MS = 5 * 60_000;
/** How long a repository with no installation is remembered: installing it is noticed within this. */
const NOT_INSTALLED_TTL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** GitHub takes an app JWT for at most ten minutes; it is made again well before. */
const JWT_LIFE_S = 9 * 60;
const JWT_REUSE_MS = 5 * 60_000;
/** GitHub's longest app name. */
const NAME_MAX = 34;

const StoredApp = z.object({
  appId: z.number().int().positive(),
  slug: z.string().min(1),
  name: z.string(),
  owner: z.string(),
  htmlUrl: z.string(),
  pem: z.string().min(1),
  createdAt: z.string(),
});
type StoredApp = z.infer<typeof StoredApp>;

/** The details of a refusal because connecting took too long, which the callback tells the owner as such (m32). */
export const EXPIRED = { reason: "expired" } as const;

const StoredState = z.object({
  hash: z.string(),
  expiresAt: z.number(),
  /** Set once the state is used: the conversion under way, which stores its app only while this is still the state. */
  converting: z.string().optional(),
});

const StoredBack = z.object({ path: z.string().startsWith("/"), expiresAt: z.number() });

const Conversion = z
  .object({
    id: z.number().int().positive(),
    slug: z.string().min(1),
    name: z.string(),
    owner: z.object({ login: z.string() }).loose().nullish(),
    html_url: z.string(),
    pem: z.string().min(1),
  })
  .loose();

/** What `/app` says of who owns the app now: one made for a person can be handed to an organization later. */
const AppOwner = z.object({ owner: z.object({ login: z.string(), type: z.string().nullish() }).loose() }).loose();

const Installation = z
  .object({
    id: z.number().int(),
    account: z.object({ login: z.string() }).loose().nullish(),
    repository_selection: z.enum(["all", "selected"]).catch("selected"),
    html_url: z.string().nullish(),
  })
  .loose();

const AccessToken = z
  .object({
    token: z.string().min(1),
    expires_at: z.string(),
    permissions: z.record(z.string(), z.string()).catch({}),
  })
  .loose();

/** What `/repos/{owner}/{repo}/installation` gives. */
type RepoInstallation = { id: number; account: string };

export interface GithubApp {
  /** Whether an app is connected, without asking GitHub. */
  connected(): "none" | "unreadable" | "ok";
  /** What Settings shows, asking GitHub which repositories the app reaches. Never the key. */
  status(): Promise<GithubAppStatus>;
  /**
   * Starts the manifest flow: a fresh one-time state, kept until GitHub sends the browser back or it runs out, and the
   * form the browser posts to GitHub. `origin` is the server's public address, which GitHub sends the browser back to.
   * `back` is the page to go on at then, kept here as GitHub's own address for it says nothing of that; Settings unless set.
   */
  start(origin: string, back?: string): GithubAppStart;
  /** The page `start` was given, while the browser may still come back from GitHub; `last` when it is back for good. */
  back(last?: boolean): string | null;
  /**
   * GitHub's return: the state has to be the one `start` made, and still fresh; it can't be used again either way. The
   * code is traded for the app's key, which is kept sealed. Throws AppError.
   */
  finish(code: string, state: string): Promise<{ slug: string; installUrl: string }>;
  /** Tells this connection from any other, a later one of the same app too; null when none can be read. */
  connection(): string | null;
  /** Forgets the app, on every board. The app stays on GitHub until the owner deletes it there. */
  disconnect(): void;
  /** Tokens for the board's projects' repositories only. */
  tokens: GithubTokens;
  /**
   * Whether the app may merge in the repository, from what it was granted there; null when that can't be told now (not
   * connected, not installed, GitHub down).
   */
  canMerge(repo: string): Promise<boolean | null>;
  /** The app's bot account (`<slug>[bot]`), whose comments are the server's own; null when none is connected. */
  botLogin(): string | null;
  /** The account that owns the app, and so the board: whose comments count as the board's own too. */
  ownerLogin(): string | null;
  /** The bots of every app the server was connected to, this one's too, without `[bot]` (services/access/githubBots.ts). */
  bots(): string[];
  /** Keeps the connected app's bot among `bots`, for after it can't be read any more: one connected by an older version. */
  keepBot(): void;
}

export interface GithubAppDeps {
  /** The server's own secrets, shared by every board on it. */
  secrets: SecretsService;
  /** `owner/name` of each repository the board's projects name: the only ones it asks GitHub for a token to. */
  repositories: () => string[];
  /** The project a repository none of them names was asked for, to say what to change (`projectWanting`). */
  wanting?: (repo: string) => Pick<Project, "title" | "repository"> | null;
  /** Keeps the bot of each app that was connected, for after it is gone. */
  bots: GithubBotsService;
  fetch?: FetchFn;
  now?: () => number;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();
const repoKey = (repo: string) => repo.trim().toLowerCase();

/**
 * What the owner's browser posts to GitHub to make the app: `manifest` in a form field of that name, to `action`, which
 * carries the one-time state.
 */
export interface GithubAppStart {
  action: string;
  manifest: string;
}

/**
 * The manifest GitHub makes the app from: private, only the permissions the board uses, and no webhook. It doesn't name
 * one that is off either: GitHub refuses a manifest whose webhook address isn't on the public internet even then, and
 * this computer's never is (ADR 0049).
 */
export function githubAppManifest(origin: string): Record<string, unknown> {
  const host = new URL(origin).host;
  return {
    name: `${BRAND.name} ${host}`.slice(0, NAME_MAX).trim(),
    url: origin,
    description: `Reads and merges pull requests for ${BRAND.name} at ${host}.`,
    // GitHub sends the browser back to these. They are the default board's, which every board's connection is.
    redirect_url: `${origin}/api/github-app/callback`,
    setup_url: `${origin}/api/github-app/installed`,
    setup_on_update: true,
    public: false,
    default_permissions: GITHUB_APP_PERMISSIONS,
    default_events: [],
  };
}

/** A JWT that signs the app in to GitHub as itself, for asking about installations and making tokens. */
export function appJwt(appId: number, pem: string, nowMs: number): string {
  // A minute back, for a clock that is a little ahead of GitHub's.
  const iat = Math.floor(nowMs / 1000) - 60;
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat, exp: iat + JWT_LIFE_S, iss: String(appId) })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(pem).toString("base64url");
  return `${unsigned}.${signature}`;
}

export function createGithubApp(deps: GithubAppDeps): GithubApp {
  const fetchFn: FetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? Date.now;
  const tokens = new Map<
    string,
    { appId: number; token: string; expiresAt: number; permissions: Record<string, string> }
  >();
  const installations = new Map<string, { appId: number; found: RepoInstallation | null; until: number }>();
  let jwt: { appId: number; value: string; until: number } | null = null;

  const stored = (): { state: "none" | "unreadable" } | { state: "ok"; app: StoredApp } => {
    const secret = deps.secrets.get(GITHUB_APP_SECRET);
    if (secret.state !== "ok") return { state: secret.state };
    try {
      return { state: "ok", app: StoredApp.parse(JSON.parse(secret.value)) };
    } catch {
      return { state: "unreadable" };
    }
  };

  const signedOut = (state: "none" | "unreadable") =>
    new GithubApiError(
      "not_signed_in",
      GITHUB_APP_HOST,
      state === "none"
        ? "GitHub isn't connected to this server: connect it in Settings, under GitHub"
        : "The server's GitHub App can't be read since the cookie secret changed: connect GitHub again in Settings",
    );

  const app = (): StoredApp => {
    const s = stored();
    if (s.state !== "ok") throw signedOut(s.state);
    return s.app;
  };

  const signIn = (a: StoredApp): string => {
    const at = now();
    if (jwt && jwt.appId === a.appId && jwt.until > at) return jwt.value;
    let value: string;
    try {
      value = appJwt(a.appId, a.pem, at);
    } catch {
      // The error of a key that won't load says nothing more, and must not carry any of it.
      throw new GithubApiError(
        "unauthorized",
        GITHUB_APP_HOST,
        "The server's GitHub App key can't be used: connect GitHub again",
      );
    }
    jwt = { appId: a.appId, value, until: at + JWT_REUSE_MS };
    return value;
  };

  /** One request to GitHub's REST API, as the app (`jwt`), with a token, or as nobody. */
  const call = async (
    path: string,
    opts: { auth: string | null; method?: "GET" | "POST"; body?: unknown },
  ): Promise<{ status: number; body: unknown; text: string; headers: Headers }> => {
    let response: Response;
    try {
      response = await fetchFn(`${API}${path}`, {
        method: opts.method ?? "GET",
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          ...(opts.auth ? { authorization: `Bearer ${opts.auth}` } : {}),
          ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new GithubApiError("request", GITHUB_APP_HOST, `Could not reach GitHub at ${GITHUB_APP_HOST}`);
    }
    const text = await response.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: classifyRestResponse says what it was.
    }
    return { status: response.status, body, text, headers: response.headers };
  };

  const notInstalled = (a: StoredApp, repo: string) =>
    new GithubApiError(
      "not_found",
      GITHUB_APP_HOST,
      `The server's GitHub App (${a.slug}) isn't installed on ${repo}: install it from Settings, under GitHub`,
    );

  /** The installation the repository is in, or null when the app isn't installed there. */
  const installationOf = async (a: StoredApp, repo: string): Promise<RepoInstallation | null> => {
    const key = repoKey(repo);
    const hit = installations.get(key);
    if (hit && hit.appId === a.appId && hit.until > now()) return hit.found;
    const answer = await call(`/repos/${key}/installation`, { auth: signIn(a) });
    if (answer.status === 401) {
      jwt = null;
      throw new GithubApiError(
        "unauthorized",
        GITHUB_APP_HOST,
        "GitHub refused the server's GitHub App: it may have been deleted. Connect GitHub again in Settings",
      );
    }
    let found: RepoInstallation | null = null;
    if (answer.status !== 404) {
      const parsed = Installation.safeParse(
        classifyRestResponse(GITHUB_APP_HOST, answer.status, answer.headers, answer.text),
      );
      if (!parsed.success)
        throw new GithubApiError("response", GITHUB_APP_HOST, "GitHub answered with an unexpected installation");
      found = { id: parsed.data.id, account: parsed.data.account?.login ?? key.split("/")[0]! };
    }
    installations.set(key, {
      appId: a.appId,
      found,
      until: now() + (found ? INSTALLATION_TTL_MS : NOT_INSTALLED_TTL_MS),
    });
    return found;
  };

  /** A token that opens this one repository, made now. */
  const mint = async (a: StoredApp, repo: string) => {
    const key = repoKey(repo);
    const installation = await installationOf(a, key);
    if (!installation) throw notInstalled(a, repo);
    const answer = await call(`/app/installations/${installation.id}/access_tokens`, {
      auth: signIn(a),
      method: "POST",
      body: { repositories: [key.split("/")[1]] },
    });
    // The installation is gone, or the repository isn't one of those chosen for it.
    if (answer.status === 404 || answer.status === 422) {
      installations.delete(key);
      throw notInstalled(a, repo);
    }
    const parsed = AccessToken.safeParse(
      classifyRestResponse(GITHUB_APP_HOST, answer.status, answer.headers, answer.text),
    );
    if (!parsed.success)
      throw new GithubApiError("response", GITHUB_APP_HOST, "GitHub answered with an unexpected token");
    const entry = {
      appId: a.appId,
      token: parsed.data.token,
      expiresAt: Date.parse(parsed.data.expires_at) || now() + 60 * 60_000,
      permissions: parsed.data.permissions,
    };
    tokens.set(key, entry);
    return entry;
  };

  /** The repository's token while it has more than TOKEN_MARGIN_MS left, else a new one. */
  const tokenFor = async (a: StoredApp, repo: string) => {
    const hit = tokens.get(repoKey(repo));
    if (hit && hit.appId === a.appId && hit.expiresAt - TOKEN_MARGIN_MS > now()) return { entry: hit, cached: true };
    return { entry: await mint(a, repo), cached: false };
  };

  /** Refuses a repository none of the board's projects names: another board's, or nobody's. */
  const requireOwn = (repo: string): void => {
    const key = repoKey(repo);
    if (deps.repositories().some((r) => repoKey(r) === key)) return;
    const address = `${GITHUB_APP_HOST}/${key}`;
    const project = deps.wanting?.(key) ?? null;
    const fix = !project
      ? `Add a project of ${address} to use it`
      : project.repository
        ? `${project.title}'s is ${project.repository}: add a project of ${address}, or change ${project.title}'s Repository in Settings, under Projects`
        : `Set ${project.title}'s Repository to ${address} in Settings, under Projects`;
    throw new GithubApiError(
      "not_found",
      GITHUB_APP_HOST,
      `${repo} isn't the repository of a project on this board, so the server's GitHub App isn't used for it here. ${fix}`,
    );
  };

  const canMergeWith = (permissions: Record<string, string>) =>
    permissions.contents === "write" && permissions.pull_requests === "write";

  /**
   * Read afresh, never from the caches: Settings is where the owner comes back to from installing the app on GitHub or
   * changing what it may do, and a remembered "not installed" or old grant would still show. The new token and
   * installation replace the remembered ones, so merging goes by them too.
   */
  const repositoryState = async (a: StoredApp, repo: string): Promise<GithubAppRepository> => {
    try {
      installations.delete(repoKey(repo));
      tokens.delete(repoKey(repo));
      const { entry } = await tokenFor(a, repo);
      return { repository: repo, state: "ok", canMerge: canMergeWith(entry.permissions), message: null };
    } catch (error) {
      const missing = error instanceof GithubApiError && error.kind === "not_found";
      return {
        repository: repo,
        state: missing ? "not_installed" : "error",
        canMerge: false,
        message: messageOf(error),
      };
    }
  };

  const keepBot = () => {
    const s = stored();
    if (s.state === "ok") deps.bots.remember(s.app.slug);
  };

  const urls = (a: StoredApp) => ({
    installUrl: `${GITHUB_APP_WEB}/apps/${a.slug}/installations/new`,
    settingsUrl: `${GITHUB_APP_WEB}/settings/apps/${a.slug}`,
  });

  /** The app's owner and its settings page, which an organization has under its own address; {} when GitHub can't say. */
  const ownerNow = async (a: StoredApp): Promise<{ owner?: string; settingsUrl?: string }> => {
    try {
      const answer = await call("/app", { auth: signIn(a) });
      const { owner } = AppOwner.parse(
        classifyRestResponse(GITHUB_APP_HOST, answer.status, answer.headers, answer.text),
      );
      if (owner.type !== "Organization") return { owner: owner.login };
      return {
        owner: owner.login,
        settingsUrl: `${GITHUB_APP_WEB}/organizations/${owner.login}/settings/apps/${a.slug}`,
      };
    } catch {
      // The installations are read beside this and say what is wrong.
      return {};
    }
  };

  return {
    connected: () => stored().state,

    async status() {
      const s = stored();
      if (s.state !== "ok") return { state: s.state };
      const a = s.app;
      const owned = ownerNow(a);
      const base = {
        state: "connected" as const,
        app: { slug: a.slug, name: a.name, owner: a.owner, htmlUrl: a.htmlUrl, ...urls(a) },
      };
      let listed: z.infer<typeof Installation>[];
      try {
        const answer = await call("/app/installations?per_page=100", { auth: signIn(a) });
        Object.assign(base.app, await owned);
        if (answer.status === 401) {
          return {
            ...base,
            installations: [],
            repositories: [],
            error: "GitHub refused the server's GitHub App: it may have been deleted. Connect GitHub again",
          };
        }
        listed = z
          .array(Installation)
          .parse(classifyRestResponse(GITHUB_APP_HOST, answer.status, answer.headers, answer.text));
      } catch (error) {
        return {
          ...base,
          installations: [],
          repositories: [],
          error: `Couldn't reach GitHub to read the app: ${messageOf(error)}`,
        };
      }
      const repositories = [...new Set(deps.repositories().map(repoKey))].sort();
      return {
        ...base,
        installations: listed.map((i) => ({
          account: i.account?.login ?? "",
          repositorySelection: i.repository_selection,
          settingsUrl: i.html_url ?? `${GITHUB_APP_WEB}/settings/installations/${i.id}`,
        })),
        repositories: await Promise.all(repositories.map((r) => repositoryState(a, r))),
        error: null,
      };
    },

    start(origin, back) {
      const state = randomBytes(32).toString("base64url");
      deps.secrets.set(
        GITHUB_APP_STATE_SECRET,
        JSON.stringify({ hash: sha256(state).toString("hex"), expiresAt: now() + STATE_TTL_MS }),
      );
      if (back) {
        const kept: z.infer<typeof StoredBack> = { path: back, expiresAt: now() + BACK_TTL_MS };
        deps.secrets.set(GITHUB_APP_BACK_SECRET, JSON.stringify(kept));
      } else deps.secrets.remove(GITHUB_APP_BACK_SECRET);
      return {
        action: `${GITHUB_APP_WEB}/settings/apps/new?state=${encodeURIComponent(state)}`,
        manifest: JSON.stringify(githubAppManifest(origin)),
      };
    },

    back(last = false) {
      const kept = deps.secrets.get(GITHUB_APP_BACK_SECRET);
      if (kept.state !== "ok") return null;
      if (last) deps.secrets.remove(GITHUB_APP_BACK_SECRET);
      const read = StoredBack.safeParse(JSON.parse(kept.value));
      return read.success && read.data.expiresAt > now() ? read.data.path : null;
    },

    async finish(code, state) {
      const pending = deps.secrets.get(GITHUB_APP_STATE_SECRET);
      const parsed = pending.state === "ok" ? StoredState.safeParse(JSON.parse(pending.value)) : null;
      const expected = parsed?.success && parsed.data.hash ? Buffer.from(parsed.data.hash, "hex") : null;
      const given = sha256(state);
      if (!expected || expected.length !== given.length || !timingSafeEqual(expected, given)) {
        throw new AppError(
          "VALIDATION",
          "That GitHub sign-in wasn't started here, or was already used: connect GitHub again",
        );
      }
      // Used once, whatever happens next: no hash matches it now. It stays as this conversion's mark while GitHub
      // answers, so that Disconnect, or connecting again, meanwhile wins over the conversion (M42).
      const converting = randomBytes(16).toString("base64url");
      deps.secrets.set(
        GITHUB_APP_STATE_SECRET,
        JSON.stringify({ hash: "", expiresAt: parsed!.data!.expiresAt, converting }),
      );
      const current = (): boolean => {
        const mark = deps.secrets.get(GITHUB_APP_STATE_SECRET);
        if (mark.state !== "ok") return false;
        const read = StoredState.safeParse(JSON.parse(mark.value));
        return read.success && read.data.converting === converting;
      };
      const done = () => {
        if (current()) deps.secrets.remove(GITHUB_APP_STATE_SECRET);
      };
      try {
        if (parsed!.data!.expiresAt <= now()) {
          throw new AppError("VALIDATION", "Connecting GitHub took more than ten minutes: connect it again", EXPIRED);
        }
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(code))
          throw new AppError("VALIDATION", "GitHub sent back a code that isn't one");
        const answer = await call(`/app-manifests/${code}/conversions`, { auth: null, method: "POST" });
        if (answer.status === 404 || answer.status === 422) {
          throw new AppError(
            "VALIDATION",
            "GitHub didn't take the code back: it works once, for an hour. Connect GitHub again",
            EXPIRED,
          );
        }
        const made = Conversion.safeParse(
          classifyRestResponse(GITHUB_APP_HOST, answer.status, answer.headers, answer.text),
        );
        if (!made.success) throw new AppError("INTERNAL", "GitHub answered with an app this server can't read");
        if (!current()) {
          throw new AppError("CONFLICT", "GitHub was disconnected, or connected again, while it answered");
        }
        const record: StoredApp = {
          appId: made.data.id,
          slug: made.data.slug,
          name: made.data.name,
          owner: made.data.owner?.login ?? "",
          htmlUrl: made.data.html_url,
          pem: made.data.pem,
          createdAt: new Date(now()).toISOString(),
        };
        deps.secrets.set(GITHUB_APP_SECRET, JSON.stringify(record));
        // Now rather than at Disconnect alone: an app that can't be read by then doesn't say what its bot is called.
        deps.bots.remember(record.slug);
        tokens.clear();
        installations.clear();
        jwt = null;
        return { slug: record.slug, installUrl: urls(record).installUrl };
      } finally {
        done();
      }
    },

    connection() {
      const s = stored();
      return s.state === "ok" ? `${s.app.appId}:${s.app.createdAt}` : null;
    },

    disconnect() {
      keepBot();
      deps.secrets.remove(GITHUB_APP_SECRET);
      deps.secrets.remove(GITHUB_APP_STATE_SECRET);
      deps.secrets.remove(GITHUB_APP_BACK_SECRET);
      tokens.clear();
      installations.clear();
      jwt = null;
    },

    tokens: {
      async get(host, repo) {
        if (host.toLowerCase() !== GITHUB_APP_HOST) {
          throw new GithubApiError(
            "not_signed_in",
            host,
            `The server's GitHub App only reaches ${GITHUB_APP_HOST}, not ${host}`,
          );
        }
        if (!repo) {
          throw new GithubApiError(
            "response",
            host,
            "The server's GitHub App needs to know which repository a call is about",
          );
        }
        requireOwn(repo);
        const { entry, cached } = await tokenFor(app(), repo);
        return { token: entry.token, cached };
      },
      clear(_host, repo) {
        if (repo) tokens.delete(repoKey(repo));
      },
    },

    async canMerge(repo) {
      const s = stored();
      if (s.state !== "ok") return null;
      try {
        requireOwn(repo);
        return canMergeWith((await tokenFor(s.app, repo)).entry.permissions);
      } catch {
        return null;
      }
    },

    botLogin() {
      const s = stored();
      return s.state === "ok" ? `${s.app.slug}[bot]` : null;
    },

    ownerLogin() {
      const s = stored();
      return s.state === "ok" && s.app.owner ? s.app.owner : null;
    },

    bots: () => deps.bots.list(),

    keepBot,
  };
}

/**
 * The app as a login (githubLogins.ts): its status stands in for `gh auth status`, read from what is stored without
 * asking GitHub, so a poll never waits on it. Whether a repository is installed shows on the call that needs it.
 */
export function githubAppLogin(app: GithubApp, opts: { log?: Logger } = {}): GithubLogin {
  const UNREADABLE = "The server's GitHub App can't be read since the cookie secret changed: connect GitHub again";
  const read = (): GitHostStatus => {
    const state = app.connected();
    const bot = app.botLogin();
    return {
      kind: "github",
      available: true,
      version: null,
      authenticated: state === "ok",
      error:
        state === "ok"
          ? null
          : state === "none"
            ? "GitHub isn't connected: connect it in Settings, under GitHub"
            : "The GitHub App can't be read since the cookie secret changed: connect GitHub again",
      accounts: state === "ok" ? [{ host: GITHUB_APP_HOST, login: bot, authenticated: true }] : [],
    };
  };
  const status: GhStatus = {
    current: read,
    check: async () => read(),
    ensure: async () => read(),
    signedInHosts: () => read().accounts,
    signedInTo: (host) => host.toLowerCase() === GITHUB_APP_HOST && app.connected() === "ok",
    rateLimit: () => null,
  };
  const notSignedIn = (host: string) =>
    host.toLowerCase() !== GITHUB_APP_HOST
      ? `The server's GitHub App only reaches ${GITHUB_APP_HOST}, not ${host}`
      : app.connected() === "unreadable"
        ? `${UNREADABLE} in Settings`
        : "GitHub isn't connected to this server: connect it in Settings, under GitHub";
  return {
    kind: "app",
    tokens: app.tokens,
    rateLimits: createGithubRateLimits(opts.log ? { log: opts.log } : {}),
    status,
    refusedMessage: notSignedIn,
    // Never asked: the app needs nothing installed.
    unavailable: () => notSignedIn(GITHUB_APP_HOST),
    notSignedIn,
    canMerge: (repo) => app.canMerge(repo),
    // The app's own comments are the token's. The owner's, by hand or by their machines' Sail, are under their login.
    ownLogins: () => {
      const owner = app.ownerLogin();
      return { users: new Set(owner ? [owner.toLowerCase()] : []), bots: new Set(app.bots()) };
    },
  };
}

/** `owner/name` of each GitHub repository the projects name (`github.com/owner/name`): what the app may be asked for. */
export function githubRepositories(projects: ReadonlyArray<{ repository: string | null }>): string[] {
  const prefix = `${GITHUB_APP_HOST}/`;
  return [
    ...new Set(
      projects.flatMap((p) => {
        const address = p.repository?.toLowerCase() ?? "";
        return address.startsWith(prefix) ? [address.slice(prefix.length)] : [];
      }),
    ),
  ];
}

/**
 * The project a pull request of `repo` belongs with when none has it as its repository: the folder project whose folder
 * is a checkout of it, else the one whose task links it, newest first. General has no repository to give it.
 */
export function projectWanting(
  { projects, tasks, links }: Pick<Services, "projects" | "tasks" | "links">,
  repo: string,
): Project | null {
  const of = projects.list().find((p) => p.onMachine?.remote === `${GITHUB_APP_HOST}/${repo}`);
  if (of) return of;
  const general = projects.findGeneral()?.id;
  const link = links
    .listByKind("pr")
    .filter((l) => l.kind === "pr" && l.ref?.host === GITHUB_APP_HOST && repoKey(l.ref.repo) === repo)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!link) return null;
  const project = projects.get(tasks.summary(link.taskId).projectId);
  return project.id === general ? null : project;
}
