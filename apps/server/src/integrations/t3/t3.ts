import type { UsageService } from "../../services/usage.ts";
import { fetchThreadUsage, type T3ThreadUsage } from "../usage/t3Usage.ts";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AGENT_HARNESSES,
  taskLabel,
  BRAND,
  type ConnectT3Result,
  isT3ThreadId,
  type ModelChoice,
  normalizeWorkspaceKey,
  parseT3ThreadInput,
  ProjectIcon,
  type Project,
  resolveOperationChoice,
  type StartT3ThreadInput,
  type T3Access,
  type T3IntegrationStatus,
  type T3LaunchOptions,
  type TaskSummary,
  type T3ModelCatalog,
  type T3ProjectCandidate,
  T3_NOT_ANSWERING,
  t3OddAnswer,
  type T3ThreadRef,
  type T3ThreadSnapshot,
  type TaskLink,
  isFollowUpThread,
  t3DesktopThreadUrl,
  t3InstanceHarness,
  type CarriedThread,
  type BoardRef,
  withBoardNote,
  withBoardServerName,
} from "@repo/contracts";
import { z } from "zod";
import type { EventBus } from "../../bus.ts";
import { AppError } from "../../errors.ts";
import type { BoardServerName } from "../agents/userMcp.ts";
import type { AttachmentsService } from "../../services/attachments.ts";
import type { LinksService, ProjectsService, SettingsService, TasksService } from "../../services/types.ts";
import { messageOf } from "../util.ts";
import { track } from "../loopMonitor.ts";
import { createJoinedReads, createSharedTimers, type SharedTimers } from "../sharing.ts";
import {
  autoLaunchSettings,
  type AutoLaunchChoice,
  type AutoLaunchSettings,
  buildLaunchOptions,
  mapFavorites,
  mapProviders,
  resolveT3Project,
  toWorkspaceStrategy,
  WireLaunchResult,
  WireRefs,
  WireServerConfig,
  WireUploadUrl,
} from "./t3Launch.ts";
import { openT3Rpc, T3RpcError, type OpenSocket, type T3RpcSession } from "./t3Rpc.ts";
import type { Logger } from "../util.ts";

export const DISCOVERY_INTERVAL_MS = 60_000;
export const LIVE_INTERVAL_MS = 20_000;
/**
 * With no thread to follow, a connection that works is only looked at this often, to notice a token that was revoked. The
 * whole shell is the only read that says so, and it can be half a megabyte. One that doesn't work, or a new token, is
 * looked at on every poll.
 */
export const IDLE_CHECK_MS = 10 * 60_000;
/** A working thread's usage is read at most this often; it is read again when the thread settles. */
const USAGE_READ_MS = 60_000;
const DISCOVERY_TIMEOUT_MS = 2_000;
const SHELL_TIMEOUT_MS = 10_000;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

// ── Wire shapes (lenient subsets of T3 Code's contracts) ─────────────────

const RuntimeFile = z.object({ origin: z.string().min(1) });

const EnvironmentDescriptor = z.object({
  environmentId: z.string().min(1),
  label: z.string().nullish(),
});

/** Subset of OrchestrationV2ThreadShell (t3code packages/contracts/src/orchestrationV2.ts). */
export const ShellThread = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  status: z.string(),
  activityRunStatus: z.string().nullish(),
  latestRunId: z.string().nullable().optional(),
  activeProviderThreadId: z.string().nullable().optional(),
  pendingRuntimeRequest: z.object({ kind: z.string() }).loose().nullish(),
  pendingBackgroundTasks: z.array(z.object({ kind: z.string() }).loose()).optional(),
  lastErrorClass: z.string().nullish(),
  lastError: z.string().nullish().catch(null),
  branch: z.string().nullish(),
  worktreePath: z.string().nullish(),
  updatedAt: z.string().nullish(),
  archivedAt: z.string().nullish(),
  // Display-only fields: an odd value degrades to null instead of failing the whole shell parse.
  settledOverride: z.string().nullish().catch(null),
  modelSelection: z
    .object({ model: z.string().nullish(), instanceId: z.string().nullish().catch(null) })
    .loose()
    .nullish()
    .catch(null),
  latestVisibleMessage: z.object({ updatedAt: z.string().nullish() }).loose().nullish().catch(null),
  latestUserMessageAt: z.string().nullish().catch(null),
  latestRunStartedAt: z.string().nullish().catch(null),
  latestRunCompletedAt: z.string().nullish().catch(null),
});
export type ShellThread = z.infer<typeof ShellThread>;

/** Subset of OrchestrationProjectShell. */
const ShellProject = z.object({
  id: z.string(),
  title: z.string(),
  workspaceRoot: z.string(),
  projectIcon: z.unknown().optional(),
  defaultModelSelection: z.unknown().optional(),
});

export type T3ShellProject = Pick<z.infer<typeof ShellProject>, "id" | "title" | "workspaceRoot">;

/** Subset of T3's `projects.mutate` result: the project as it now is. */
const WireMutatedProject = z.object({ id: z.string().min(1), title: z.string(), workspaceRoot: z.string() }).loose();

export const ShellSnapshot = z.object({
  threads: z.array(ShellThread),
  archivedThreads: z.array(ShellThread).optional(),
  projects: z.array(ShellProject),
});
export type ShellSnapshot = z.infer<typeof ShellSnapshot>;

// ── Pure mapping ─────────────────────────────────────────────────────────

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/**
 * Mirrors T3's sidebar resolution: client-runtime `presentThreadShell`/`shellRuntime`
 * (state/models.ts) feeding web `resolveSidebarThreadStatus` (Sidebar.logic.ts).
 * T3's "ready" splits into "done" (latest run completed) and "idle" (otherwise).
 */
export function mapThreadStatus(thread: ShellThread): T3ThreadSnapshot["status"] {
  const request = thread.pendingRuntimeRequest;
  if (request && request.kind !== "user_input" && request.kind !== "auth_refresh") return "approval";
  if (request?.kind === "user_input") return "input";
  // Subagents/monitors/background tasks hold completion; a left-running command does not.
  const parkAtIdle =
    (thread.pendingBackgroundTasks ?? []).some((task) => task.kind !== "command") && thread.status !== "failed";
  const hasRuntime = (thread.latestRunId ?? null) !== null || (thread.activeProviderThreadId ?? null) !== null;
  if (!hasRuntime && !parkAtIdle) return "idle";
  const runtimeStatus = parkAtIdle ? "idle" : (thread.activityRunStatus ?? thread.status);
  if (ACTIVE_RUN_STATUSES.has(runtimeStatus)) return "working";
  if (runtimeStatus === "idle") return "waiting";
  if (runtimeStatus === "failed") return "failed";
  if (runtimeStatus === "completed") return "done";
  return "idle";
}

/**
 * Newest message or run stamp. Loosely based on T3's `resolveSettledThreadTimestamp` (client-runtime
 * threadSort.ts), but without `settledAt` and with the latest visible message, so a running thread reads
 * as active. That stamp moves while the agent streams, so a working thread's snapshot changes on most
 * polls (one event per 20s). `updatedAt` is only the fallback: settling or renaming bumps it too.
 */
export function threadLastActivityAt(thread: ShellThread): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of [
    thread.latestVisibleMessage?.updatedAt,
    thread.latestUserMessageAt,
    thread.latestRunStartedAt,
    thread.latestRunCompletedAt,
  ]) {
    const ms = candidate ? Date.parse(candidate) : Number.NaN;
    if (candidate && Number.isFinite(ms) && ms > latestMs) {
      latest = candidate;
      latestMs = ms;
    }
  }
  return latest ?? thread.updatedAt ?? null;
}

export function mapThreadSnapshot(thread: ShellThread): T3ThreadSnapshot {
  return {
    title: thread.title,
    status: mapThreadStatus(thread),
    // T3's auto-settle writes the same override as a manual settle (Orchestrator), so this covers both.
    settled: thread.settledOverride === "settled",
    archived: thread.archivedAt != null,
    lastActivityAt: threadLastActivityAt(thread),
    model: thread.modelSelection?.model ?? null,
    harness: thread.modelSelection?.instanceId ? t3InstanceHarness(thread.modelSelection.instanceId) : null,
    branch: thread.branch ?? null,
  };
}

/** Parses a T3 project icon into ours, reading T3's legacy lucide+monogramText shape. Invalid → null. */
export function parseT3Icon(raw: unknown): ProjectIcon | null {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value && typeof value === "object" && "kind" in value && value.kind === "lucide") {
    const legacy = value as { monogramText?: unknown; monogram?: unknown; color?: unknown };
    const text = legacy.monogramText ?? legacy.monogram;
    if (typeof text === "string") value = { kind: "monogram", text, color: legacy.color };
  }
  const parsed = ProjectIcon.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// ── Discovery ────────────────────────────────────────────────────────────

export interface Discovery {
  detected: boolean;
  origin: string | null;
  environmentId: string | null;
  label: string | null;
  /** Not detected because it didn't answer in time: something runs at its address, so it isn't called not running. */
  silent: boolean;
}

const NOT_DETECTED: Discovery = { detected: false, origin: null, environmentId: null, label: null, silent: false };

/** Whether a request was given up by its own `AbortSignal.timeout`, as opposed to refused. */
const timedOut = (error: unknown): boolean => error instanceof Error && error.name === "TimeoutError";

/** A response's JSON, or null when it isn't any. One that stops coming halfway is `late()`'s to tell. */
const jsonOf = (response: Response, late: () => Error): Promise<unknown> =>
  response.json().catch((error: unknown) => {
    if (timedOut(error)) throw late();
    return null;
  });

/** Reads `<t3Home>/userdata/server-runtime.json` and probes the unauthenticated environment descriptor. */
export async function discoverT3(t3Home: string, fetchFn: FetchFn): Promise<Discovery> {
  let origin: string;
  try {
    const runtime = RuntimeFile.safeParse(
      JSON.parse(readFileSync(join(t3Home, "userdata", "server-runtime.json"), "utf8")),
    );
    if (!runtime.success) return NOT_DETECTED;
    origin = runtime.data.origin.replace(/\/+$/, "");
  } catch {
    return NOT_DETECTED;
  }
  try {
    const response = await fetchFn(`${origin}/.well-known/t3/environment`, {
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) return NOT_DETECTED;
    const descriptor = EnvironmentDescriptor.safeParse(await response.json());
    if (!descriptor.success) return NOT_DETECTED;
    return {
      detected: true,
      origin,
      environmentId: descriptor.data.environmentId,
      label: descriptor.data.label ?? null,
      silent: false,
    };
  } catch (error) {
    // A T3 Code that has quit leaves its runtime file, but its address then refuses the connection at once.
    return timedOut(error) ? { ...NOT_DETECTED, silent: true } : NOT_DETECTED;
  }
}

export class ShellError extends Error {
  constructor(
    message: string,
    /** T3 didn't answer at all (as opposed to answering with a refusal). */
    readonly unreachable = false,
  ) {
    super(message);
  }
}

/**
 * T3 Code couldn't be reached (not running yet, not answering): worth another try in a minute, unlike a launch it
 * refused. `withRpc` tags its own unreachable failures the same way.
 */
export const t3Unavailable = (message: string) => new AppError("VALIDATION", message, { t3: "unreachable" });

/** Whether a failure means T3 Code couldn't be reached, so a later attempt may well work. */
export function isT3Unavailable(error: unknown): boolean {
  return error instanceof AppError && (error.details as { t3?: unknown } | undefined)?.t3 === "unreachable";
}

/** Parses a T3 response; a mismatch means T3's protocol moved on, which the user should hear about. */
function parseWire<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AppError("VALIDATION", `Unexpected ${what} from T3 Code (its protocol may have changed)`);
  }
  return parsed.data;
}

const T3_TOKEN_REVOKED = "Token expired or revoked. Paste a new pairing link";
const T3_TOKEN_SCOPE = "Token lacks the orchestration:read scope";

/** Whether a live-status error is T3 Code refusing the token, as opposed to not answering or answering oddly. */
export const isT3TokenRefusal = (message: string | null): boolean =>
  message === T3_TOKEN_REVOKED || message === T3_TOKEN_SCOPE;

/** GET /api/orchestration/shell with a bearer session token (scope orchestration:read). */
export async function fetchShell(origin: string, token: string, fetchFn: FetchFn): Promise<ShellSnapshot> {
  let response: Response;
  try {
    response = await fetchFn(`${origin}/api/orchestration/shell`, {
      headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2", accept: "application/json" },
      signal: AbortSignal.timeout(SHELL_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ShellError(timedOut(error) ? T3_NOT_ANSWERING : `T3 Code unreachable: ${messageOf(error)}`, true);
  }
  if (response.status === 401) throw new ShellError(T3_TOKEN_REVOKED);
  if (response.status === 403) throw new ShellError(T3_TOKEN_SCOPE);
  if (!response.ok) throw new ShellError(t3OddAnswer(`HTTP ${response.status}`));
  const parsed = ShellSnapshot.safeParse(await jsonOf(response, () => new ShellError(T3_NOT_ANSWERING, true)));
  if (!parsed.success) throw new ShellError(t3OddAnswer());
  return parsed.data;
}

/**
 * What is read of this computer's T3 Code, once for every board's store on it: a caller joins a read that hasn't started
 * yet. The answer is the whole T3 Code's, so each store picks out its own threads.
 */
export interface T3Reads {
  discover(): Promise<Discovery>;
  shell(origin: string, bearer: string): Promise<ShellSnapshot>;
}

export function createT3Reads(t3Home: string, fetchFn: FetchFn): T3Reads {
  const discoveries = createJoinedReads<Discovery>();
  const shells = createJoinedReads<ShellSnapshot>();
  return {
    discover: () => discoveries("", () => discoverT3(t3Home, fetchFn)),
    shell: (origin, bearer) => shells(`${origin}\0${bearer}`, () => fetchShell(origin, bearer, fetchFn)),
  };
}

// ── Pairing ──────────────────────────────────────────────────────────────

/** T3's pairing codes: 12 characters from an alphabet without 0, 1, I and O. */
const PAIRING_CODE = /^[2-9A-HJ-NP-Z]{12}$/;

/** What the board needs: read threads for live status, operate to start them. */
const TOKEN_SCOPES = "orchestration:read orchestration:operate";

const TokenResult = z.object({ access_token: z.string().min(1), scope: z.string().optional() });

/**
 * The one-time code in a T3 pairing link (`t3code://app/pair#token=…` or `<origin>/pair#token=…`) or a bare
 * pairing code. Null for anything else, which is taken to be a bearer token minted with the CLI.
 */
export function parsePairingCode(value: string): string | null {
  const trimmed = value.trim();
  const fromLink = /[#?&]token=([^&\s]+)/.exec(trimmed)?.[1];
  // Codes are upper case, but people retype them; CLI tokens contain dots, so they never match.
  const code = (fromLink ?? trimmed).toUpperCase();
  return PAIRING_CODE.test(code) ? code : null;
}

/** Whether a value is shaped like a pairing link, so a bad one isn't saved as a token. */
export function looksLikePairingLink(value: string): boolean {
  return /[#?&]token=/.test(value);
}

/**
 * Trades a pairing code for a bearer token (OAuth token exchange), asking only for the board's scopes. `computer` is
 * what the user calls the computer T3 Code runs on, for a refusal.
 */
export async function exchangePairingCode(
  origin: string,
  code: string,
  fetchFn: FetchFn,
  computer = "this computer",
): Promise<{ token: string; scopes: string[] | null }> {
  let response: Response;
  try {
    response = await fetchFn(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: code,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        scope: TOKEN_SCOPES,
        client_label: BRAND.name,
        client_device_type: "bot",
      }).toString(),
      signal: AbortSignal.timeout(SHELL_TIMEOUT_MS),
    });
  } catch (error) {
    throw new AppError("VALIDATION", timedOut(error) ? T3_NOT_ANSWERING : `T3 Code unreachable: ${messageOf(error)}`);
  }
  if (response.status === 401) {
    // The same answer for each, so it can't say which.
    throw new AppError(
      "VALIDATION",
      "This pairing link has expired, was already used or was made for another computer. " +
        `In T3 Code, open Settings → Sharing & access, pick ${computer} there and create a new link`,
    );
  }
  const body = await jsonOf(response, () => new AppError("VALIDATION", T3_NOT_ANSWERING));
  if (response.status === 400 && (body as { reason?: unknown } | null)?.reason === "scope_not_granted") {
    throw new AppError(
      "VALIDATION",
      "This pairing link doesn't allow “View environment”. Create one that allows “View environment” and “Operate tasks”",
    );
  }
  if (!response.ok) throw new AppError("VALIDATION", `T3 Code returned HTTP ${response.status}`);
  const result = parseWire(TokenResult, body, "token response");
  // RFC 6749 lets the server omit `scope` when it granted exactly what was asked.
  return { token: result.access_token, scopes: result.scope?.split(" ") ?? null };
}

export interface T3SqliteProject {
  t3ProjectId: string;
  title: string;
  workspaceRoot: string;
  icon: ProjectIcon | null;
}

/**
 * Reads projects from a private temp copy of `statev2.sqlite` (+ -wal/-shm). T3's live
 * database file is never opened. The copy is deleted before returning. `tempRoot` is injectable so
 * tests can observe cleanup in a private directory.
 */
export function readT3ProjectsFromSqlite(t3Home: string, tempRoot: string = tmpdir()): T3SqliteProject[] {
  const source = join(t3Home, "userdata", "statev2.sqlite");
  if (!existsSync(source)) return [];
  const dir = mkdtempSync(join(tempRoot, `${BRAND.id}-t3-`));
  try {
    const copy = join(dir, "statev2.sqlite");
    copyFileSync(source, copy);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(source + suffix)) copyFileSync(source + suffix, copy + suffix);
    }
    const db = openCopy(copy);
    try {
      const columns = new Set(
        (db.prepare("PRAGMA table_info(projection_projects)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (columns.size === 0) return [];
      const iconColumn = columns.has("project_icon_json") ? "project_icon_json" : "NULL";
      const rows = db
        .prepare(
          `SELECT project_id, title, workspace_root, ${iconColumn} AS project_icon_json
           FROM projection_projects WHERE deleted_at IS NULL ORDER BY created_at ASC`,
        )
        .all() as Array<{
        project_id: string;
        title: string;
        workspace_root: string;
        project_icon_json: string | null;
      }>;
      return rows.map((row) => ({
        t3ProjectId: row.project_id,
        title: row.title,
        workspaceRoot: row.workspace_root,
        icon: row.project_icon_json ? parseT3Icon(row.project_icon_json) : null,
      }));
    } finally {
      db.close();
    }
  } finally {
    // Windows can briefly hold SQLite file handles after close; retry instead of failing.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * Opens the private copy read-only. A copied WAL database may need recovery that a
 * read-only connection cannot do; since the file is our own copy, fall back to read-write.
 */
function openCopy(path: string): DatabaseSync {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch {
    return new DatabaseSync(path);
  }
}

// ── Integration ──────────────────────────────────────────────────────────

export interface T3Services {
  links: Pick<LinksService, "listByKind" | "setSnapshot" | "add" | "readStamp">;
  settings: Pick<SettingsService, "get" | "t3Token" | "update" | "t3Access" | "setT3Access">;
  projects: Pick<ProjectsService, "list" | "create" | "get">;
  tasks: Pick<TasksService, "summary">;
  attachments: Pick<AttachmentsService, "forLaunch" | "claimIds">;
  /** Optional so tests that fake the services needn't; the board's own always has it. */
  usage?: Pick<UsageService, "scanThread">;
}

export type ThreadLink = Extract<TaskLink, { kind: "t3_thread" }>;

export interface TaskThreadInput extends AutoLaunchChoice {
  prompt: string;
  /** T3 de-duplicates launches by it, so a retry with the same id returns the thread instead of a second one. */
  commandId: string;
  /** The thread's title in T3 Code; defaults to the task's number and title. */
  title?: string;
  /** A follow-up on finished work: linked with role "followup", so the board never messages it (see startThread). */
  followUp?: boolean;
  /**
   * Awaited right before the launch call goes to T3 Code, after its options, branches and images; a throw launches
   * nothing. Sail asks here whether its start still may (a machine's start lease, ADR 0048, and Start planned's rule).
   * A launch passed on to another machine (remoteT3) can't carry it: that machine asks its own.
   */
  beforeLaunch?: () => Promise<void>;
}

/** A thread launched without the dialog: its link and what was chosen for it. */
export interface TaskThreadLaunch extends AutoLaunchSettings {
  link: TaskLink;
  /** Why the task's suggested model wasn't used, if it wasn't. */
  suggestionUnavailable: string | null;
}

/** A carried task's thread launched without the dialog (`launchCarriedThread`): the thread, for Cortex to link. */
export interface CarriedThreadLaunch extends AutoLaunchSettings, CarriedThread {
  url: string;
  /** Why the task's suggested model wasn't used, if it wasn't. */
  suggestionUnavailable: string | null;
}

/** Where a thread works: its worktree (null for the project's own checkout, or one not made yet) and branch. */
export interface ThreadWorkspace {
  worktreePath: string | null;
  branch: string | null;
  /**
   * The run's status as T3 has it, read like `mapThreadStatus` does (the active run's, else the latest run's):
   * "preparing" while the workspace is set up, then "starting", "running", "failed", …
   */
  runStatus: string;
  /** Null until T3 has made the thread's first run. */
  latestRunId: string | null;
  /** Why the latest run failed, e.g. "Workspace preparation failed during provision worktree: …". */
  lastError: string | null;
  /** When T3 last changed the thread, to tell a fresh failure from one read before a retry. */
  updatedAt: string | null;
}

export interface ResolvedThread {
  ref: T3ThreadRef;
  /** Set when the thread was linked without checking that it exists. */
  warning?: string;
}

/** A task a runner doesn't hold yet, as the board describes it for its launch options (`projectOptions`). */
export interface ProjectOptionsFor {
  task: Pick<TaskSummary, "labels" | "suggestedModel">;
  choice?: ModelChoice | undefined;
}

type LaunchTarget = { taskId: string } | { projectId: string; task?: ProjectOptionsFor["task"] };

export interface T3Integration {
  status(): T3IntegrationStatus;
  discover(): Promise<T3IntegrationStatus>;
  /** One live-status poll: shell request + snapshot updates for matching thread links. */
  pollLive(): Promise<void>;
  /**
   * The status of threads in this machine's T3 Code that no link here names: a Cortex's tasks, whose links live on
   * Cortex alone (ADR 0042). A thread T3 Code doesn't have is left out; null when T3 Code can't be asked.
   */
  threadStatus(threadIds: readonly string[]): Promise<Map<string, T3ThreadSnapshot> | null>;
  listProjects(): Promise<T3ProjectCandidate[]>;
  importProjects(ids: string[]): Promise<Project[]>;
  /** T3 Code's projects as its live shell has them now. Throws a sentence when T3 can't be asked. */
  liveProjects(): Promise<T3ShellProject[]>;
  /**
   * The T3 project a launch for one of this server's projects would start its thread in, found as a launch finds it;
   * null when T3 Code has none. Throws when T3 can't be asked.
   */
  projectFor(projectId: string): Promise<T3ShellProject | null>;
  /**
   * Makes a project in T3 Code for a folder (`projects.mutate` with `project.create`, which the operate scope allows),
   * and answers it as T3 has it.
   */
  createProject(input: { title: string; workspaceRoot: string }): Promise<T3ShellProject>;
  /**
   * Models, refs and defaults for the "Start in T3 Code" dialog of a task. `choice` is a custom hand-off's model, which
   * the suggestion then follows instead of the task's own.
   */
  launchOptions(taskId: string, choice?: ModelChoice): Promise<T3LaunchOptions>;
  /**
   * The same for a thread about a whole project (Suggest epics), which has no suggested model. On a runner, `as` is a
   * task it doesn't hold yet (`projectOptions`, ADR 0020): what of it picks the model, and a hand-off's choice.
   */
  projectLaunchOptions(projectId: string, as?: ProjectOptionsFor): Promise<T3LaunchOptions>;
  /** T3's providers and models, for mapping model tiers to a T3 model in settings. */
  modelCatalog(): Promise<T3ModelCatalog>;
  /** Starts a T3 thread for a task with the prompt as its first message, then links it to the task. */
  startThread(taskId: string, input: StartT3ThreadInput, actor: string): Promise<TaskLink>;
  /** Starts a task's thread without the dialog, on the settings autoLaunchSettings picks, then links it. */
  launchTaskThread(taskId: string, input: TaskThreadInput, actor: string): Promise<TaskThreadLaunch>;
  /**
   * On a runner of a Cortex, which keeps no copy of the task (ADR 0042): `startThread` for the task Cortex sent, its
   * `projectId` this machine's own. Links nothing: answers the thread, which Cortex links. `beforeLaunch` is the last
   * word before T3 Code's launch call, as for `launchTaskThread`.
   */
  startCarriedThread(
    task: TaskSummary,
    input: StartT3ThreadInput,
    opts?: { beforeLaunch?: () => Promise<void> },
  ): Promise<CarriedThread>;
  /**
   * Starts a thread about a whole project, in its current checkout: a planning session for several of its tasks (ADR
   * 0064). Links nothing: answers the thread. A retry with the same `commandId` gets the same one.
   */
  startProjectThread(
    projectId: string,
    input: Omit<StartT3ThreadInput, "workspace" | "title"> & { title: string },
  ): Promise<T3ThreadRef>;
  /** The same as `startCarriedThread` for `launchTaskThread`. */
  launchCarriedThread(task: TaskSummary, input: TaskThreadInput): Promise<CarriedThreadLaunch>;
  /**
   * Posts a message into a linked thread, as if the user had typed it: T3 starts a turn, or queues it behind
   * the running one. `commandId` de-duplicates retries. Needs the orchestration:operate scope. The board's own messages
   * say which board they are from when there are several; one somebody wrote (`asTyped`) goes as it is. `beforeSend`
   * is the last word before the message goes, with nothing awaited between (a machine's start lease, ADR 0048).
   */
  sendToThread(
    link: ThreadLink,
    text: string,
    commandId: string,
    options?: { asTyped?: boolean; beforeSend?: () => Promise<void> },
  ): Promise<void>;
  /**
   * Stops the turn going in a linked thread, as its Stop button does, and holds whatever is queued behind it. False
   * when none is going. Needs the orchestration:operate scope.
   */
  interruptThread(link: ThreadLink, reason: string): Promise<boolean>;
  /** The thread's workspace from the live shell; null when T3 can't say. */
  threadWorkspace(link: Pick<ThreadLink, "ref">): Promise<ThreadWorkspace | null>;
  /** A thread's token usage from its projection; null when T3 isn't reachable or the board has no token. */
  threadUsage(threadId: string): Promise<T3ThreadUsage | null>;
  /**
   * Asks T3 to prepare the workspace of a run whose preparation failed (a worktree fetch that collided, say) again, in
   * the same thread. `commandId` de-duplicates retries. T3 refuses a run that failed for any other reason. `beforeSend`
   * is the last word before the command goes, as for `sendToThread`.
   */
  retryPreparation(
    link: Pick<ThreadLink, "ref">,
    runId: string,
    commandId: string,
    options?: { beforeSend?: () => Promise<void> },
  ): Promise<void>;
  /**
   * Turns a bare thread id (as T3's "Copy thread ID" gives) or a browser URL of this T3 into a thread ref in the
   * detected environment, checking the thread exists. Null when the value is neither. Throws when T3 is connected
   * and has no such thread, or when it isn't detected so there is no environment to link into. When T3 can't be
   * asked (no token, unreachable) the ref is returned with a warning instead.
   */
  resolveThread(value: string): Promise<ResolvedThread | null>;
  /** Refreshes one thread link. Returns false when it is not a T3 thread link. */
  refresh(link: TaskLink): Promise<boolean>;
  test(): Promise<T3IntegrationStatus>;
  /** Saves a token, exchanging a pairing link or code for one first, then checks it with a live poll. */
  connect(value: string): Promise<ConnectT3Result>;
  start(): void;
  stop(): void;
}

/**
 * The prompt, naming the board as the thread's agent has it. Refused where the agent hasn't got the board and the name
 * leads to another server: it would do the board's work there. That goes by the entry alone, never by the prompt, whose
 * text can hold any address; one that leads to the board without this machine's runner is refused too, as nothing here
 * can tell.
 */
function namingBoard(prompt: string, board: BoardServerName | null): string {
  if (!board) return prompt;
  const { name, taken } = board;
  if (name !== null) return withBoardServerName(prompt, name);
  if (taken && withBoardServerName(prompt, "") !== prompt) {
    const { label } = AGENT_HARNESSES[taken.harness];
    throw new AppError(
      "CONFLICT",
      taken.inProject
        ? `In this project, ${label} uses "${taken.name}" for another MCP server than this machine's, so the thread might not reach the board. Rename or remove the project's entry (claude mcp get ${taken.name} shows it), or add the board under another name.`
        : `${label} uses "${taken.name}" for another MCP server than this machine's and has no working entry for the board, so the thread might not reach it. Connect ${label} to the board on this machine under Providers in Settings, then start the thread again.`,
    );
  }
  return prompt;
}

export function createT3Integration(deps: {
  t3Home: string;
  bus: EventBus;
  services: () => T3Services;
  /** The board, where a thread here reaches several (withBoardNote). */
  boardRef?: () => BoardRef | null;
  /**
   * What the agent of a thread on a T3 provider instance calls the board's MCP server in a folder, for the prompt the
   * thread starts with; no name leaves the prompt as it came.
   */
  boardName?: (instanceId: string, cwd: string) => Promise<BoardServerName>;
  fetch?: FetchFn;
  openSocket?: OpenSocket;
  log?: Logger;
  /** Poll with no browser connected: a runner has none, and its board shows the status it reads. */
  always?: boolean;
  /** Shared with the machine's other stores, on a runner; this one's own unless set. */
  reads?: T3Reads;
  timers?: SharedTimers;
  /**
   * This machine, on a runner: a thread started here is linked with it (`ref.machine`), so the board knows the thread
   * is in this machine's T3 Code and reaches it through this machine.
   */
  machine?: () => { id: string; name: string };
  /**
   * A runner's own way to find a project's T3 project, asked first: by folder, then the stored one, then another clone
   * of the same repository, storing what it finds (fleet/runner/t3Projects.ts). Null leaves it to the stored
   * id and folder, as on a board.
   */
  findProject?: (project: Project, projects: readonly T3ShellProject[]) => Promise<T3ShellProject | null>;
  /** Opens a project's folder before a launch reads or starts anything there; throws when it doesn't answer in time. */
  openFolder?: (folder: string) => Promise<void>;
  /** The sentence for a project T3 Code has no project for; "<title> isn't a project in T3 Code" otherwise. */
  missingProject?: (project: Project) => string;
}): T3Integration {
  const fetchFn: FetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
  const reads = deps.reads ?? createT3Reads(deps.t3Home, fetchFn);
  const sharedTimers = deps.timers ?? createSharedTimers();
  const log = deps.log ?? console;
  const boardRef = () => deps.boardRef?.() ?? null;
  let discovery: Discovery = NOT_DETECTED;
  let live: { liveStatus: T3IntegrationStatus["liveStatus"]; error: string | null } = {
    liveStatus: "off",
    error: null,
  };
  let discovered = false;
  let discovering: Promise<T3IntegrationStatus> | null = null;
  let polling: Promise<void> | null = null;
  /** The last look at the live status: when, and with which token. */
  let checked: { at: number; bearer: string } | null = null;
  const leaveTimers: Array<() => void> = [];

  const token = (): string | null => {
    try {
      return deps.services().settings.t3Token();
    } catch {
      return null;
    }
  };

  const current = (): T3IntegrationStatus => {
    const { silent: _, ...found } = discovery;
    return { ...found, ...live };
  };

  /** Why there is no T3 Code to act on, while none is detected. */
  const undetected = (): string => (discovery.silent ? T3_NOT_ANSWERING : "T3 Code is not running");

  /** Applies a state change and publishes integrations.changed when the visible status changed. */
  const commit = (next: { discovery?: Discovery; live?: typeof live }) => {
    const before = JSON.stringify(current());
    if (next.discovery) discovery = next.discovery;
    if (next.live) live = next.live;
    // Without a token or a detected server there is no live status to report.
    if (!discovery.detected || !token())
      live = { liveStatus: "off", error: discovery.silent ? T3_NOT_ANSWERING : null };
    const after = current();
    if (JSON.stringify(after) !== before) deps.bus.publish({ type: "integrations.changed", t3: after });
  };

  const discover = (): Promise<T3IntegrationStatus> => {
    discovering ??= reads.discover().then((next) => {
      discovered = true;
      discovering = null;
      commit({ discovery: next });
      return current();
    });
    return discovering;
  };

  const ensureDiscovered = async () => {
    if (!discovered) await discover();
  };

  /**
   * Discovery for an action that needs T3 now. A not-detected answer can be stale (the first discovery after a restart
   * can catch T3 mid-start, and the timer is up to a minute away), so it is looked at again before anyone gives up.
   */
  const ensureDetected = async () => {
    await ensureDiscovered();
    if (!discovery.detected) await discover();
  };

  /** When each shell was asked for: what it says of a thread is as of then (SnapshotRead). */
  const askedAtOf = new WeakMap<ShellSnapshot, string>();

  /** Fetches the shell, recording live status. `unreachable`: T3 gave no answer at all, as opposed to a refusal. */
  const fetchLive = async (): Promise<{ shell: ShellSnapshot | null; unreachable: boolean }> => {
    const bearer = token();
    if (!bearer || !discovery.detected || !discovery.origin) {
      commit({});
      return { shell: null, unreachable: false };
    }
    checked = { at: Date.now(), bearer };
    try {
      // On the clock runs end by, which never goes back (`links.readStamp`).
      const askedAt = deps.services().links.readStamp();
      const shell = await reads.shell(discovery.origin, bearer);
      askedAtOf.set(shell, askedAt);
      commit({ live: { liveStatus: "ok", error: null } });
      return { shell, unreachable: false };
    } catch (error) {
      const message = messageOf(error);
      if (live.error !== message) log.warn(`[t3] live status: ${message}`);
      commit({ live: { liveStatus: "error", error: message } });
      return { shell: null, unreachable: error instanceof ShellError && error.unreachable };
    }
  };

  /** The live shell, recording live status. Null when unavailable. */
  const loadShell = async (): Promise<ShellSnapshot | null> => (await fetchLive()).shell;

  /** Each linked thread's last status, to read its usage once more when it settles. */
  const lastStatus = new Map<string, T3ThreadSnapshot["status"]>();
  /** When each thread's usage was last read, so a working thread is read at most once a minute. */
  const usageReadAt = new Map<string, number>();

  /** Reads a linked thread's usage while it works and once when it settles (docs/features/token-usage.md). */
  const readUsage = (threadId: string, status: T3ThreadSnapshot["status"]) => {
    const before = lastStatus.get(threadId);
    lastStatus.set(threadId, status);
    const working = status === "working";
    const settled = before === "working" && !working;
    const now = Date.now();
    if (!settled && !(working && now - (usageReadAt.get(threadId) ?? 0) >= USAGE_READ_MS)) return;
    usageReadAt.set(threadId, now);
    const usage = deps.services().usage;
    usage?.scanThread(threadId).catch((error: unknown) => log.warn(`[t3] usage of ${threadId}: ${messageOf(error)}`));
  };

  const applyShell = (shell: ShellSnapshot, links: ReadonlyArray<ThreadLink>) => {
    const threads = new Map<string, ShellThread>();
    for (const thread of [...shell.threads, ...(shell.archivedThreads ?? [])]) threads.set(thread.id, thread);
    const linksService = deps.services().links;
    for (const link of links) {
      if (link.ref.environmentId !== discovery.environmentId) continue;
      const thread = threads.get(link.ref.threadId);
      if (!thread) continue;
      const snapshot = mapThreadSnapshot(thread);
      const readAt = askedAtOf.get(shell);
      linksService.setSnapshot(link.id, snapshot, readAt ? { readAt } : {});
      readUsage(link.ref.threadId, snapshot.status);
    }
  };

  const threadUsage = async (threadId: string): Promise<T3ThreadUsage | null> => {
    await ensureDiscovered().catch(() => null);
    const bearer = token();
    if (!bearer || !discovery.detected || !discovery.origin) return null;
    return fetchThreadUsage(discovery.origin, bearer, threadId, fetchFn);
  };

  const threadLinks = (): ThreadLink[] =>
    deps
      .services()
      .links.listByKind("t3_thread")
      .filter((link): link is ThreadLink => link.kind === "t3_thread");

  /** Whether the poll has something to find out: a thread to follow, or whether the connection works. */
  const pollDue = (): boolean => {
    const bearer = token();
    if (!bearer) return false;
    if (live.liveStatus !== "ok" || checked?.bearer !== bearer || Date.now() - checked.at >= IDLE_CHECK_MS) return true;
    const machineId = deps.machine?.().id;
    return threadLinks().some(
      ({ ref }) => ref.environmentId === discovery.environmentId && (!ref.machine || ref.machine.id === machineId),
    );
  };

  const pollLive = (): Promise<void> => {
    polling ??= (async () => {
      try {
        await ensureDiscovered();
        const links = threadLinks();
        const shell = await loadShell();
        if (shell) applyShell(shell, links);
      } catch (error) {
        log.warn(`[t3] live poll failed: ${messageOf(error)}`);
      } finally {
        polling = null;
      }
    })();
    return polling;
  };

  /**
   * The task's T3 project and the live shell, or a clear reason why a thread can't be started. A launch is for a task,
   * which the thread is then linked to, or for a project as a whole. Failures to reach T3 are tagged (isT3Unavailable).
   */
  /** T3 Code's live shell and where it is, for an action that needs it now; a clear reason when it can't be had. */
  const liveShell = async () => {
    await ensureDetected();
    if (!discovery.detected) throw t3Unavailable(undetected());
    const bearer = token();
    if (!bearer) throw new AppError("VALIDATION", "No T3 Code token configured");
    let { shell, unreachable } = await fetchLive();
    if (!shell && unreachable) {
      // The T3 found earlier may have restarted on another port since: look again before giving up.
      await discover();
      if (discovery.detected) ({ shell, unreachable } = await fetchLive());
    }
    const { origin, environmentId } = discovery;
    if (!shell || !origin || !environmentId) {
      const reason = discovery.detected ? (live.error ?? "T3 Code is unavailable") : undetected();
      throw discovery.detected && !unreachable ? new AppError("VALIDATION", reason) : t3Unavailable(reason);
    }
    return { shell, origin, environmentId, bearer };
  };

  /** A project's T3 project: a runner matches its board's projects in its Projects card's order, else as a board does. */
  const findT3Project = async (project: Project, shell: ShellSnapshot) =>
    (await deps.findProject?.(project, shell.projects)) ?? resolveT3Project(project, shell);

  const launchContext = async (target: LaunchTarget) => {
    const { shell, origin, environmentId, bearer } = await liveShell();
    const task = "taskId" in target ? deps.services().tasks.summary(target.taskId) : null;
    // What picks the model: the task, or one a runner doesn't hold yet, which the board described.
    const modelFrom = task ?? ("task" in target ? (target.task ?? null) : null);
    const project = deps.services().projects.get("projectId" in target ? target.projectId : task!.projectId);
    const t3Project = await findT3Project(project, shell);
    if (!t3Project)
      throw new AppError("VALIDATION", deps.missingProject?.(project) ?? `${project.title} isn't a project in T3 Code`);
    // Whichever way it was found: it may be another clone than the runner's checkout, on a drive of its own.
    await deps.openFolder?.(t3Project.workspaceRoot);
    return { task, modelFrom, shell, t3Project, origin, environmentId, bearer };
  };

  const openRpc = (origin: string, bearer: string) =>
    openT3Rpc({
      origin,
      token: bearer,
      fetch: fetchFn,
      ...(deps.openSocket ? { openSocket: deps.openSocket } : {}),
    });

  const readConfig = async (rpc: T3RpcSession) =>
    parseWire(WireServerConfig, await rpc.request("server.getConfig", {}), "server config");

  const rpcFailure = (error: unknown): unknown =>
    error instanceof T3RpcError ? new AppError("VALIDATION", error.message, { t3: error.kind }) : error;

  /** Runs requests on one RPC session, closing it afterwards and turning RPC failures into AppErrors. */
  const withRpc = async <T>(origin: string, bearer: string, run: (rpc: T3RpcSession) => Promise<T>): Promise<T> => {
    let rpc: T3RpcSession | null = null;
    try {
      rpc = await openRpc(origin, bearer);
      return await run(rpc);
    } catch (error) {
      throw rpcFailure(error);
    } finally {
      rpc?.close();
    }
  };

  type EarlySession = { rpc: T3RpcSession; config: Awaited<ReturnType<typeof readConfig>> } | { error: unknown };

  /** Slower than this and a launch-options load is logged with the time each stage took. */
  const SLOW_LAUNCH_OPTIONS_MS = 1500;

  /** Launch options, and whether T3 answered the ref listing (a failed one looks like a folder without git). */
  const loadLaunchOptions = async (
    target: LaunchTarget,
    choice?: ModelChoice,
  ): Promise<{ options: T3LaunchOptions; refsListed: boolean; refsUnreachable: boolean }> => {
    const started = performance.now();
    const stages: string[] = [];
    const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      const at = performance.now();
      try {
        return await run();
      } finally {
        stages.push(`${name} ${Math.round(performance.now() - at)}ms`);
      }
    };
    try {
      // The ticket, the WebSocket and server.getConfig don't depend on the shell, so they start now and run while the
      // shell loads. A failure waits in the promise until the context is known, so its errors keep their priority.
      await timed("discovery", ensureDetected);
      if (!discovery.detected) throw t3Unavailable(undetected());
      const bearer = token();
      const earlyOrigin = bearer ? discovery.origin : null;
      const early =
        earlyOrigin && bearer
          ? timed("rpc+config", async (): Promise<EarlySession> => {
              let rpc: T3RpcSession | null = null;
              try {
                rpc = await openRpc(earlyOrigin, bearer);
                return { rpc, config: await readConfig(rpc) };
              } catch (error) {
                rpc?.close();
                return { error };
              }
            })
          : null;
      let ctx: Awaited<ReturnType<typeof launchContext>>;
      try {
        ctx = await timed("shell", () => launchContext(target));
      } catch (error) {
        // Not waited for: the context's error is returned at once, and a session the early start opens is closed.
        void early?.then((lost) => ("rpc" in lost ? lost.rpc.close() : undefined));
        throw error;
      }
      const earlySession = early ? await early : null;
      // When T3 moved or the token changed while the shell loaded, the early session is to the wrong one.
      let ready: Extract<EarlySession, { rpc: T3RpcSession }> | null = null;
      if (earlySession) {
        if (earlyOrigin !== ctx.origin || bearer !== ctx.bearer) {
          if ("rpc" in earlySession) earlySession.rpc.close();
        } else if ("rpc" in earlySession) ready = earlySession;
        else if (!(earlySession.error instanceof T3RpcError && earlySession.error.kind === "unreachable")) {
          throw rpcFailure(earlySession.error);
        }
        // An unreachable T3 that the shell then reached (it restarted meanwhile): opened again below.
      }
      let rpc: T3RpcSession | null = ready?.rpc ?? null;
      try {
        rpc ??= await timed("rpc", () => openRpc(ctx.origin, ctx.bearer));
        const session = rpc;
        // Refs are optional: a folder that isn't a git repo (or a failed listing) just offers the current checkout.
        let refsUnreachable = false;
        const refsLoad = timed("refs", () =>
          session
            .request("vcs.listRefs", { cwd: ctx.t3Project.workspaceRoot, limit: 100 })
            .then((value) => WireRefs.safeParse(value).data ?? null)
            .catch((error: unknown) => {
              refsUnreachable = error instanceof T3RpcError && error.kind === "unreachable";
              return null;
            }),
        );
        const config = ready ? ready.config : await timed("config", () => readConfig(session));
        const refs = await refsLoad;
        const options = buildLaunchOptions({
          config,
          refs,
          shell: ctx.shell,
          t3Project: ctx.t3Project,
          model: ctx.modelFrom
            ? resolveOperationChoice(
                "launch",
                {
                  task: { labels: ctx.modelFrom.labels, suggestedModel: ctx.modelFrom.suggestedModel },
                  automation: choice ? [choice] : [],
                },
                deps.services().settings.get(),
              )
            : null,
          reason: ctx.modelFrom?.suggestedModel?.reason ?? null,
        });
        return { options, refsListed: refs !== null, refsUnreachable };
      } catch (error) {
        throw rpcFailure(error);
      } finally {
        rpc?.close();
      }
    } finally {
      const total = Math.round(performance.now() - started);
      if (total >= SLOW_LAUNCH_OPTIONS_MS) log.warn(`[t3] slow launch options (${total}ms): ${stages.join(", ")}`);
    }
  };

  const modelCatalog = async (): Promise<T3ModelCatalog> => {
    await ensureDetected();
    const { origin } = discovery;
    if (!discovery.detected || !origin) throw t3Unavailable(undetected());
    const bearer = token();
    if (!bearer) throw new AppError("VALIDATION", "No T3 Code token configured");
    return withRpc(origin, bearer, async (rpc) => {
      const config = await readConfig(rpc);
      return { providers: mapProviders(config), favorites: mapFavorites(config) };
    });
  };

  /**
   * Uploads an image to T3 Code as a pending attachment: a signed URL over the RPC, then the bytes to it. Returns the
   * attachment as `initialMessage` refers to it.
   */
  const uploadImage = async (
    rpc: T3RpcSession,
    origin: string,
    image: { filename: string; mime: string; path: string },
  ) => {
    const bytes = readFileSync(image.path);
    const meta = { name: image.filename, mimeType: image.mime, sizeBytes: bytes.length };
    const url = parseWire(
      WireUploadUrl,
      await rpc.request("attachments.createUploadUrl", { type: "image", ...meta }),
      "upload URL",
    );
    // The bytes go to T3 itself only, whatever the answer says.
    const target = new URL(url.relativeUrl, origin);
    if (target.origin !== new URL(origin).origin) {
      throw new AppError("VALIDATION", "Unexpected upload URL from T3 Code (its protocol may have changed)");
    }
    let response: Response;
    try {
      response = await fetchFn(target.toString(), {
        method: "POST",
        headers: { "content-type": image.mime },
        body: bytes,
      });
    } catch (error) {
      throw t3Unavailable(`Couldn't upload ${image.filename} to T3 Code: ${messageOf(error)}`);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
      throw new AppError(
        "VALIDATION",
        `T3 Code refused ${image.filename} (${response.status}${detail ? `: ${detail}` : ""})`,
      );
    }
    return { type: "image" as const, id: url.attachmentId, ...meta };
  };

  /**
   * Uploads the launch's images, then sends the launch, and returns the new thread's id. An image of a task's launch
   * may belong to that task already (a retry after the first attempt claimed it); any other launch takes unclaimed ones.
   */
  const launch = async (
    ctx: Awaited<ReturnType<typeof launchContext>>,
    input: StartT3ThreadInput,
    title: string,
    taskId: string | null,
    beforeLaunch?: () => Promise<void>,
  ): Promise<string> => {
    const { options, ...selection } = input.modelSelection;
    // Resolved first, so an image that is gone starts nothing.
    const images = input.attachmentIds?.length
      ? deps.services().attachments.forLaunch(input.attachmentIds, taskId)
      : [];
    const board = await deps.boardName?.(selection.instanceId, ctx.t3Project.workspaceRoot).catch(() => null);
    const prompt = namingBoard(input.prompt, board ?? null);
    const result = await withRpc(ctx.origin, ctx.bearer, async (rpc) => {
      // One after another: they are a few small files, and the first failure stops the launch before it is sent.
      const attachments = [];
      for (const image of images) attachments.push(await uploadImage(rpc, ctx.origin, image));
      // T3 needs the thread's id up front to file uploaded images under it.
      const threadId = input.threadId ?? (attachments.length > 0 ? randomUUID() : undefined);
      // The last word before T3 Code starts the thread: nothing is awaited between it and the call.
      await beforeLaunch?.();
      // A launch in this computer's own T3 Code, kept on Cortex on purpose for a T3 client it may ship later (ownT3 in
      // integrations/index.ts); a machine's T3 Code is reached through the machine instead.
      const raw = await rpc.request("orchestration.launchThread", {
        commandId: input.commandId ?? randomUUID(),
        ...(threadId ? { threadId } : {}),
        projectId: ctx.t3Project.id,
        title,
        modelSelection: options.length > 0 ? { ...selection, options } : selection,
        runtimeMode: input.runtimeMode,
        // T3's plan mode sits behind a client beta flag the board can't read; a thread started in it may
        // have no visible way out. "Plan with me" is carried by the prompt instead.
        interactionMode: "default",
        workspaceStrategy: toWorkspaceStrategy(input.workspace),
        initialMessage: { text: withBoardNote(prompt, boardRef()), attachments },
      });
      // The command was sent, so T3 may have accepted it; tag the failure so a retry keeps the commandId.
      const parsed = WireLaunchResult.safeParse(raw);
      if (!parsed.success) {
        throw new AppError("VALIDATION", "Unexpected launch result from T3 Code (its protocol may have changed)", {
          t3: "protocol-after-send",
        });
      }
      return parsed.data;
    });
    return result.threadId;
  };

  /** A thread just started here, as its link names it. */
  const refOf = (ctx: { environmentId: string }, threadId: string): T3ThreadRef => ({
    environmentId: ctx.environmentId,
    threadId,
    ...(deps.machine ? { machine: deps.machine() } : {}),
  });

  const startThread = async (
    taskId: string,
    input: StartT3ThreadInput,
    actor: string,
    title?: string,
    /** Asked for a follow-up (the card's dialog, or start_task_thread in follow-up mode). */
    followUpAsked = false,
    beforeLaunch?: () => Promise<void>,
  ): Promise<TaskLink> => {
    const ctx = await launchContext({ taskId });
    const threadId = await launch(
      ctx,
      input,
      title ?? `${taskLabel(ctx.task!)} ${ctx.task!.title}`,
      taskId,
      beforeLaunch,
    );
    // A thread the user opens on finished work is to ask about it: the board must not hand it review messages meant
    // for the thread that did the work (see implementingThread).
    const followUp = isFollowUpThread(ctx.task!.status, followUpAsked);
    const link = deps
      .services()
      .links.add(taskId, { t3Thread: refOf(ctx, threadId) }, actor, followUp ? { role: "followup" } : {});
    // The images now belong to the task: backed up and deleted with it, and listed by get_task. After the link, so a
    // failure here can't leave a started thread unlinked; T3 has its own copy either way.
    if (input.attachmentIds?.length) {
      try {
        deps.services().attachments.claimIds(taskId, input.attachmentIds);
      } catch (error) {
        log.warn(`[t3] couldn't give the launch's images to the task: ${messageOf(error)}`);
      }
    }
    void pollLive();
    return link;
  };

  /** A carried task's thread (`startCarriedThread`): started as `startThread` starts one, and linked nowhere here. */
  const startCarried = async (
    task: TaskSummary,
    input: StartT3ThreadInput,
    title?: string,
    followUpAsked = false,
    beforeLaunch?: () => Promise<void>,
  ): Promise<CarriedThread> => {
    const ctx = await launchContext({ projectId: task.projectId, task });
    const threadId = await launch(ctx, input, title ?? `${taskLabel(task)} ${task.title}`, task.id, beforeLaunch);
    void pollLive();
    return { thread: refOf(ctx, threadId), followUp: isFollowUpThread(task.status, followUpAsked) };
  };

  const startProjectThread: T3Integration["startProjectThread"] = async (projectId, input) => {
    const ctx = await launchContext({ projectId });
    const threadId = await launch(ctx, { ...input, workspace: { mode: "current" } }, input.title, null);
    void pollLive();
    return refOf(ctx, threadId);
  };

  /** What a launch without the dialog starts with, from the options for `target`, or why it can't. */
  const autoLaunchFor = async (target: LaunchTarget, choice: Omit<TaskThreadInput, "prompt" | "commandId">) => {
    const { options, refsListed, refsUnreachable } = await loadLaunchOptions(target, choice.modelChoice);
    // Unattended, a failed listing must not fall back to the shared checkout the way the dialog's choice does. A
    // launch that names its workspace needs no listing.
    if (!refsListed && !choice.workspace) {
      const reason = "T3 Code couldn't list the project's branches, so the thread can't get its own worktree";
      // A dropped connection is T3 still coming up; a refusal or an odd answer is not.
      throw refsUnreachable ? t3Unavailable(reason) : new AppError("VALIDATION", reason);
    }
    const auto = autoLaunchSettings(options, choice);
    if (!auto.ok) throw new AppError("VALIDATION", auto.reason);
    const unavailable =
      auto.unavailable ??
      (choice.work && !choice.defaultModel && !choice.modelSelection
        ? (options.suggestion?.unavailable ?? null)
        : null);
    return { launch: auto.launch, unavailable };
  };

  const launchCarriedThread = async (
    task: TaskSummary,
    { prompt, commandId, title, followUp = false, beforeLaunch, ...choice }: TaskThreadInput,
  ): Promise<CarriedThreadLaunch> => {
    const auto = await autoLaunchFor({ projectId: task.projectId, task }, choice);
    const started = await startCarried(task, { prompt, commandId, ...auto.launch }, title, followUp, beforeLaunch);
    return {
      ...started,
      url: t3DesktopThreadUrl(started.thread),
      ...auto.launch,
      suggestionUnavailable: auto.unavailable,
    };
  };

  const launchTaskThread = async (
    taskId: string,
    { prompt, commandId, title, followUp = false, beforeLaunch, ...choice }: TaskThreadInput,
    actor: string,
  ): Promise<TaskThreadLaunch> => {
    const auto = await autoLaunchFor({ taskId }, choice);
    const link = await startThread(taskId, { prompt, commandId, ...auto.launch }, actor, title, followUp, beforeLaunch);
    return { link, ...auto.launch, suggestionUnavailable: auto.unavailable };
  };

  /** The live origin and token for acting on a thread of this environment, or a clear reason why not. */
  const threadAccess = async (link: Pick<ThreadLink, "ref">) => {
    await ensureDetected();
    const { origin, environmentId } = discovery;
    if (!discovery.detected || !origin) throw t3Unavailable(undetected());
    if (link.ref.environmentId !== environmentId) {
      throw new AppError("VALIDATION", "This thread belongs to a different T3 Code environment");
    }
    const bearer = token();
    if (!bearer) throw new AppError("VALIDATION", "No T3 Code token configured");
    return { origin, bearer };
  };

  // On Cortex this reaches its own computer's T3 Code only for a thread link that names no machine (one brought from an
  // old board, nudged by Sail): kept on purpose for a T3 client Cortex may ship later (ownT3 in integrations/index.ts).
  const sendToThread: T3Integration["sendToThread"] = async (
    link,
    text,
    commandId,
    { asTyped = false, beforeSend } = {},
  ) => {
    const { origin, bearer } = await threadAccess(link);
    await withRpc(origin, bearer, async (rpc) => {
      // Nothing awaited between it and the message: the connection is open by now.
      await beforeSend?.();
      return rpc.request("orchestration.dispatchCommand", {
        type: "message.dispatch",
        // The board acts for the user over the same socket as T3's web client.
        createdBy: "user",
        creationSource: "web",
        commandId,
        threadId: link.ref.threadId,
        messageId: randomUUID(),
        text: asTyped ? text : withBoardNote(text, boardRef()),
        attachments: [],
        // T3 resolves "auto" against the thread's state: start now when idle, else queue or steer.
        deliveryIntent: "auto",
        dispatchMode: { type: "queue_after_active" },
      });
    });
    void pollLive();
  };

  const threadWorkspace = async (link: Pick<ThreadLink, "ref">): Promise<ThreadWorkspace | null> => {
    if (link.ref.environmentId !== discovery.environmentId) return null;
    const shell = await loadShell();
    const thread = [...(shell?.threads ?? []), ...(shell?.archivedThreads ?? [])].find(
      (t) => t.id === link.ref.threadId,
    );
    return thread
      ? {
          worktreePath: thread.worktreePath ?? null,
          branch: thread.branch ?? null,
          runStatus: thread.activityRunStatus ?? thread.status,
          latestRunId: thread.latestRunId ?? null,
          lastError: thread.lastError ?? null,
          updatedAt: thread.updatedAt ?? null,
        }
      : null;
  };

  const retryPreparation: T3Integration["retryPreparation"] = async (link, runId, commandId, { beforeSend } = {}) => {
    const { origin, bearer } = await threadAccess(link);
    await withRpc(origin, bearer, async (rpc) => {
      // Nothing awaited between it and the command: the connection is open by now.
      await beforeSend?.();
      return rpc.request("orchestration.dispatchCommand", {
        type: "prepared-run.retry",
        commandId,
        threadId: link.ref.threadId,
        runId,
      });
    });
    void pollLive();
  };

  const interruptThread = async (link: ThreadLink, reason: string): Promise<boolean> => {
    const { origin, bearer } = await threadAccess(link);
    const thread = await threadWorkspace(link);
    if (!thread?.latestRunId || !ACTIVE_RUN_STATUSES.has(thread.runStatus)) return false;
    await withRpc(origin, bearer, (rpc) =>
      rpc.request("orchestration.dispatchCommand", {
        type: "run.interrupt",
        commandId: randomUUID(),
        threadId: link.ref.threadId,
        runId: thread.latestRunId,
        reason,
        // Or the next queued message would start the agent again.
        holdQueue: true,
      }),
    );
    void pollLive();
    return true;
  };

  const resolveThread = async (value: string): Promise<ResolvedThread | null> => {
    await ensureDiscovered();
    if (!discovery.detected && isT3ThreadId(value)) {
      throw new AppError(
        "VALIDATION",
        `${discovery.silent ? T3_NOT_ANSWERING : "T3 Code isn't running"}, so the board can't tell which environment ` +
          `this thread ID belongs to. ${discovery.silent ? "Try again" : "Start T3 Code"}, or link the thread with its ` +
          "t3code:// link",
      );
    }
    const ref = discovery.detected ? parseT3ThreadInput(value, discovery) : null;
    if (!ref) return null;
    if (!token()) {
      return { ref, warning: "Linked without checking the thread exists: no T3 Code token is configured" };
    }
    const shell = await loadShell();
    if (!shell) {
      return { ref, warning: `Linked without checking the thread exists: ${live.error ?? "T3 Code is unavailable"}` };
    }
    const known = [...shell.threads, ...(shell.archivedThreads ?? [])].some((t) => t.id === ref.threadId);
    if (!known) throw new AppError("VALIDATION", `No T3 Code thread with ID ${ref.threadId}`);
    return { ref };
  };

  /** The live shell's projects, or why T3 Code can't be asked, as a sentence. */
  const liveProjects = async (): Promise<T3ShellProject[]> =>
    (await liveShell()).shell.projects.map(({ id, title, workspaceRoot }) => ({ id, title, workspaceRoot }));

  const projectFor = async (projectId: string): Promise<T3ShellProject | null> => {
    const { shell } = await liveShell();
    const found = await findT3Project(deps.services().projects.get(projectId), shell);
    return found ? { id: found.id, title: found.title, workspaceRoot: found.workspaceRoot } : null;
  };

  const createProject = async (input: { title: string; workspaceRoot: string }): Promise<T3ShellProject> => {
    const { origin, bearer } = await liveShell();
    const projectId = randomUUID();
    const raw = await withRpc(origin, bearer, (rpc) =>
      rpc.request("projects.mutate", {
        type: "project.create",
        commandId: randomUUID(),
        projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
      }),
    );
    // Older T3 servers answer nothing useful; the id is the one asked for either way.
    const made = WireMutatedProject.safeParse(raw);
    return made.success
      ? { id: made.data.id, title: made.data.title, workspaceRoot: made.data.workspaceRoot }
      : { id: projectId, title: input.title, workspaceRoot: input.workspaceRoot };
  };

  const listProjects = async (): Promise<T3ProjectCandidate[]> => {
    await ensureDiscovered();
    let source: T3SqliteProject[] | null = null;
    const shell = await loadShell();
    if (shell) {
      source = shell.projects.map((p) => ({
        t3ProjectId: p.id,
        title: p.title,
        workspaceRoot: p.workspaceRoot,
        icon: parseT3Icon(p.projectIcon ?? null),
      }));
    }
    if (!source) {
      try {
        source = readT3ProjectsFromSqlite(deps.t3Home);
      } catch (error) {
        log.warn(`[t3] could not read T3 projects: ${messageOf(error)}`);
        source = [];
      }
    }
    const existing = new Map<string, string>();
    for (const project of deps.services().projects.list({ includeArchived: true })) {
      const key = project.workspaceKey ?? (project.workspaceRoot ? normalizeWorkspaceKey(project.workspaceRoot) : null);
      if (key) existing.set(key, project.id);
    }
    return source.map((p) => ({
      ...p,
      existingProjectId: existing.get(normalizeWorkspaceKey(p.workspaceRoot)) ?? null,
    }));
  };

  return {
    status() {
      if (!discovered) void discover();
      return current();
    },
    discover,
    pollLive,

    async threadStatus(threadIds) {
      // Cortex asks about sessions alone too, every few seconds, and the shell is a big read.
      if (threadIds.length === 0) return new Map();
      await ensureDiscovered().catch(() => null);
      const shell = await loadShell();
      if (!shell) return null;
      const wanted = new Set(threadIds);
      return new Map(
        [...shell.threads, ...(shell.archivedThreads ?? [])]
          .filter((thread) => wanted.has(thread.id))
          .map((thread) => [thread.id, mapThreadSnapshot(thread)] as const),
      );
    },
    threadUsage,
    listProjects,
    liveProjects,
    projectFor,
    createProject,
    launchOptions: async (taskId, choice) => (await loadLaunchOptions({ taskId }, choice)).options,
    projectLaunchOptions: async (projectId, as) =>
      (await loadLaunchOptions({ projectId, ...(as ? { task: as.task } : {}) }, as?.choice)).options,
    modelCatalog,
    // The public one is the card's launch dialog; launchTaskThread (MCP, Sail) starts threads internally.
    startThread: (taskId, input, actor) => startThread(taskId, input, actor, input.title, input.followUp === true),
    launchTaskThread,
    startCarriedThread: (task, input, opts) =>
      startCarried(task, input, input.title, input.followUp === true, opts?.beforeLaunch),
    startProjectThread,
    launchCarriedThread,
    sendToThread,
    threadWorkspace,
    interruptThread,
    retryPreparation,
    resolveThread,
    async importProjects(ids) {
      const wanted = new Set(ids);
      const candidates = (await listProjects()).filter((c) => wanted.has(c.t3ProjectId) && !c.existingProjectId);
      const projects = deps.services().projects;
      const created: Project[] = [];
      for (const candidate of candidates) {
        try {
          created.push(
            projects.create({
              title: candidate.title,
              workspaceRoot: candidate.workspaceRoot,
              icon: candidate.icon,
              t3ProjectId: candidate.t3ProjectId,
            }),
          );
        } catch (error) {
          if (error instanceof AppError && error.code === "CONFLICT") continue;
          throw error;
        }
      }
      return created;
    },
    async refresh(link) {
      if (link.kind !== "t3_thread") return false;
      // A thread in a connected machine's T3 Code: that machine reads it, and its status comes with the task's changes.
      if (link.ref.machine && link.ref.machine.id !== deps.machine?.().id) return true;
      await ensureDiscovered();
      if (!discovery.detected) throw new AppError("VALIDATION", undetected());
      if (link.ref.environmentId !== discovery.environmentId) {
        throw new AppError("VALIDATION", "This thread belongs to a different T3 Code environment");
      }
      if (!token()) throw new AppError("VALIDATION", "No T3 Code token configured");
      const shell = await loadShell();
      if (!shell) throw new AppError("VALIDATION", live.error ?? "T3 Code live status unavailable");
      applyShell(shell, [link]);
      return true;
    },
    async test() {
      await discover();
      await pollLive();
      return current();
    },
    async connect(value) {
      const code = parsePairingCode(value);
      if (!code && looksLikePairingLink(value)) {
        throw new AppError(
          "VALIDATION",
          "That isn't a T3 pairing link. Create one in T3 Code under Settings → Sharing & access",
        );
      }
      let bearer = value.trim();
      let warning: string | undefined;
      // Known only from a pairing link's answer; a token pasted as it is says nothing about what it allows.
      let access: T3Access = null;
      if (code) {
        await discover();
        if (!discovery.detected || !discovery.origin) throw new AppError("VALIDATION", undetected());
        const exchanged = await exchangePairingCode(discovery.origin, code, fetchFn, deps.machine?.().name);
        bearer = exchanged.token;
        // T3 grants whichever requested scopes the link allows, so a read-only link still pairs.
        if (exchanged.scopes) {
          access = exchanged.scopes.includes("orchestration:operate") ? "operate" : "read-only";
        }
        if (access === "read-only") {
          warning = "Connected read-only. To start threads from tasks, pair a link that allows “Operate tasks”";
        }
      }
      const store = deps.services().settings;
      // The token first: a new one clears what the old one allowed.
      store.update({ t3Token: bearer });
      store.setT3Access(access);
      const settings = store.get();
      // A poll already in flight used the previous token; wait it out so the check uses the new one.
      await polling;
      await pollLive();
      return { settings, t3: current(), ...(warning ? { warning } : {}) };
    },
    start() {
      const discoverTracked = () => void track("T3 discovery", discover);
      discoverTracked();
      leaveTimers.push(
        sharedTimers.every("T3 discovery", DISCOVERY_INTERVAL_MS, discoverTracked),
        sharedTimers.every("T3 poll", LIVE_INTERVAL_MS, () => {
          if ((deps.always || deps.bus.size > 0) && pollDue()) void track("T3 poll", pollLive);
        }),
      );
    },
    stop() {
      for (const leave of leaveTimers.splice(0)) leave();
    },
  };
}
