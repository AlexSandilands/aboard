import {
  isLinkReasonKey,
  SAIL_ACTOR,
  type BoardEvent,
  type InboxNotification,
  type T3IntegrationStatus,
  type T3ThreadRef,
} from "@repo/contracts";
import { generateKeyBetween } from "fractional-indexing";
import { randomUUID } from "node:crypto";
import type { EventBus } from "../bus.ts";
import { nowIso, openTransaction, parseJson, transaction, type Db, type OpenTransaction } from "../db/database.ts";
import type { ConnectorAccessRepo } from "../db/repos/connectorAccess.ts";
import type { PasskeysRepo } from "../db/repos/passkeys.ts";
import type { DevicesRepo } from "../db/repos/devices.ts";
import type { Repos } from "../db/repos/index.ts";
import type { SecretsRepo } from "../db/repos/secrets.ts";
import { AppError } from "../errors.ts";
import { loadSailStatus } from "./sail.ts";
import { endQuietNotice, unreadNotifications } from "./notifications.ts";
import { storedProviderList } from "./settings.ts";
import { noSharedChange, withShared, type SharedChange, type SharedRepos } from "./sharedRepos.ts";
import { assembleSummaries } from "./summaries.ts";

/** Change notes collected during a write; turned into BoardEvents after commit. */
export interface Effects {
  /** The task's card changed (publishes task.upserted and task.detail_changed). */
  task(id: string): void;
  /** Only the task's detail view changed. */
  detail(id: string): void;
  project(id: string): void;
  projectDeleted(id: string): void;
  taskDeleted(id: string): void;
  /** Label colour overrides changed (publishes labels.colors_changed). */
  labelColors(): void;
  /** Sail runs, settings or pause changed (publishes sail.changed). */
  sail(): void;
  /** A notification was recorded (publishes notification.created). */
  notified(notification: InboxNotification): void;
  /** Notifications were read (publishes notifications.changed). */
  notificationsChanged(): void;
  /** A suggested change was made or decided (publishes suggestions.changed). */
  suggestions(): void;
  /** The board's skills, or a machine's choice for one, changed (publishes skills.changed). */
  skills(): void;
  /** The added providers changed (publishes providers.changed). */
  providers(): void;
  /** Something shown in Settings changed (publishes settings.changed). */
  settings(): void;
  /** The board's time zone was set (publishes time_zone.changed). */
  timeZone(zone: string): void;
  /** Appends a logbook_entries row and marks the task's card changed. */
  log(taskId: string, actor: string, type: string, payload?: Record<string, unknown>): void;
}

/** What a write touched, for the hooks that run before it commits. */
export interface WriteMarks {
  /** Tasks whose card or detail was marked changed, deleted ones left out. */
  tasks: readonly string[];
  /** Those whose plan was written anew, which can change what its steps say without changing their titles. */
  replanned: readonly string[];
  /** Those an agent is seen at work on: moved to In Progress or Review, or given a session or thread of their own. */
  workedOn: readonly string[];
  /** Projects marked changed, deleted ones too. */
  projects: readonly string[];
  /** Tasks deleted or purged. */
  deletedTasks: readonly string[];
}

/** Log entries that can leave a task Done or archived (`status_changed`, `closed`, `archived`). */
const FINISHING_EVENTS: ReadonlySet<string> = new Set(["status_changed", "closed", "archived"]);

/** The log entry of a plan written over the one before. */
const PLAN_WRITTEN = "plan_set";

/** Whether a log entry is an agent at work (`WriteMarks.workedOn`). Sail links the sessions of its reviewers too. */
const showsWork = (actor: string, type: string, payload: Record<string, unknown> = {}): boolean =>
  (type === "status_changed" && (payload.to === "in_progress" || payload.to === "review")) ||
  (type === "link_added" && (payload.kind === "agent_session" || payload.kind === "t3_thread") && actor !== SAIL_ACTOR);

interface Pending {
  tasks: Set<string>;
  replanned: Set<string>;
  workedOn: Set<string>;
  details: Set<string>;
  projects: Set<string>;
  deletedProjects: Set<string>;
  deletedTasks: Set<string>;
  labelColors: boolean;
  sail: boolean;
  /** Tasks logged as moved, closed or archived in this write: the ones that may have just finished. */
  finishing: Set<string>;
  notified: InboxNotification[];
  notificationsChanged: boolean;
  suggestions: boolean;
  skills: boolean;
  providers: boolean;
  settings: boolean;
  timeZone: string | null;
  /** Set once the write touches what every board shares: the server's own write, open beside this one, and what changed. */
  shared: { open: OpenTransaction; change: SharedChange } | null;
}

const nothingPending = (): Pending => ({
  tasks: new Set(),
  replanned: new Set(),
  workedOn: new Set(),
  details: new Set(),
  projects: new Set(),
  deletedProjects: new Set(),
  deletedTasks: new Set(),
  labelColors: false,
  sail: false,
  finishing: new Set(),
  notified: [],
  notificationsChanged: false,
  suggestions: false,
  skills: false,
  providers: false,
  settings: false,
  timeZone: null,
  shared: null,
});

/**
 * What a board shares with the others on its server (ADRs 0033, 0050): the devices, and one set of settings, with Sail's
 * switches for every project, the custom automations and the skills (`SharedRepos`). A server with no list of boards (a
 * runner, a test of one board) keeps them in the board's own database.
 */
export interface ServerData extends SharedRepos {
  /** The database they are in. */
  db: Db;
  devices: DevicesRepo;
  /** What apps connected by signing in hold (ADR 0035). */
  connectors: ConnectorAccessRepo;
  /** The owner's passkeys, on a Cortex that signs in with them. */
  passkeys: PasskeysRepo;
  /** Credentials every board on the server shares, such as its GitHub App (ADR 0034). */
  secrets: SecretsRepo;
  /** Runs `fn` in a transaction of its own database, which an archived board may write to as well. */
  write: <T>(fn: () => T) => T;
  /** Opens such a transaction for the caller to end. */
  open: () => OpenTransaction;
  /** Tells every open page that the devices, or what one may do, changed. */
  devicesChanged: () => void;
}

export interface Core {
  db: Db;
  /**
   * The board's own tables, and in their place where they are the server's (services/sharedRepos.ts): a service needn't
   * know which.
   */
  repos: Repos;
  server: ServerData;
  bus: EventBus;
  t3Status: () => T3IntegrationStatus;
  /** The clock, swapped in by tests. */
  now: () => Date;
  /**
   * When something happened, for ordering what was asked against what ended (a thread's read against the end of the
   * run that launched it, ADR 0048): the wall clock as an ISO string, but never before a time it gave already, so a
   * step back of the clock can't put a later event before an earlier one. Until the clock is back past that time,
   * what happens ties with it, and a tie counts as before: the rule is only more cautious meanwhile. Within this
   * process.
   */
  stamp(): string;
  /**
   * Runs `fn` in a transaction and publishes the collected BoardEvents after it commits.
   * Nested calls join the outer write; nothing is published if the transaction throws.
   *
   * A write that touches what every board shares opens one on the server's database too. The two are separate files, so
   * they can't commit as one: the server's commits right after the board's, and both roll back when `fn` throws.
   */
  write<T>(fn: (fx: Effects) => T): T;
  /**
   * Publishes the events of `fn`'s effects and writes nothing: what an archived board, which nothing may write to, tells
   * its open pages of a change made on another board.
   */
  announce(fn: (fx: Omit<Effects, "log">) => void): void;
  /**
   * An id for something a service makes (a step, a link). Random, except inside `withIds`, where the ids another
   * machine gave the same things are handed out again, in order, so both name them the same.
   */
  newId(): string;
  /** Runs `fn` and returns the ids `newId` gave out during it, in order. */
  recordIds<T>(fn: () => T): { result: T; ids: string[] };
  /** Runs `fn` with `newId` handing out `ids` in order, then random ones once they run out. */
  withIds<T>(ids: readonly string[], fn: () => T): T;
  /** Runs `hook` inside every outermost write, after its work and before it commits; a throw rolls the write back. */
  beforeCommit(hook: (marks: WriteMarks, fx: Effects) => void): void;
  /** Runs `hook` after every outermost write has committed and published. */
  afterCommit(hook: () => void): void;
}

/** Builds the shared write/flush machinery used by every service. */
export function createCore(deps: {
  db: Db;
  repos: Repos;
  bus: EventBus;
  t3Status: () => T3IntegrationStatus;
  now?: () => Date;
  server?: ServerData;
  /** Why this board can't be changed, or null: it is archived. */
  readOnly?: () => string | null;
  /** Tells the server's other boards what a write of this one changed for all of them, once it has committed. */
  sharedChanged?: (change: SharedChange) => void;
}): Core {
  const { db, bus, server } = deps;
  const now = deps.now ?? (() => new Date());
  let lastStamp = 0;
  let pending: Pending | null = null;
  const beforeCommitHooks: Array<(marks: WriteMarks, fx: Effects) => void> = [];
  const afterCommitHooks: Array<() => void> = [];
  let recording: string[] | null = null;
  let supplied: string[] | null = null;
  const repos = server
    ? withShared(deps.repos, server, () => {
        // Outside a write nothing would tell the other boards, nor undo it with what it belongs to.
        if (!pending) throw new Error("What every board shares is written inside core.write");
        return (pending.shared ??= { open: server.open(), change: noSharedChange() }).change;
      })
    : deps.repos;
  /** The unread count last published, to tell whether deleting tasks changed it. */
  let lastUnread = unreadNotifications(repos, now());

  const effectsFor = (p: Pending): Effects => ({
    task: (id) => p.tasks.add(id),
    detail: (id) => p.details.add(id),
    project: (id) => p.projects.add(id),
    projectDeleted: (id) => p.deletedProjects.add(id),
    taskDeleted: (id) => p.deletedTasks.add(id),
    labelColors: () => {
      p.labelColors = true;
    },
    sail: () => {
      p.sail = true;
    },
    notified: (notification) => {
      p.notified.push(notification);
    },
    notificationsChanged: () => {
      p.notificationsChanged = true;
    },
    skills: () => {
      p.skills = true;
    },
    suggestions: () => {
      p.suggestions = true;
    },
    providers: () => {
      p.providers = true;
    },
    settings: () => {
      p.settings = true;
    },
    timeZone: (zone) => {
      p.timeZone = zone;
    },
    log: (taskId, actor, type, payload) => {
      repos.logbook.append(taskId, nowIso(), actor, type, payload);
      if (FINISHING_EVENTS.has(type)) p.finishing.add(taskId);
      if (type === PLAN_WRITTEN) p.replanned.add(taskId);
      if (showsWork(actor, type, payload)) p.workedOn.add(taskId);
      if (endQuietNotice(repos, taskId, actor, nowIso())) p.notificationsChanged = true;
      p.tasks.add(taskId);
    },
  });

  /**
   * A thread several tasks share notifies once, under one of them. When that task finishes while another one linked
   * to the thread is still open, the thread is still waiting on the user, so the notification moves to that task
   * instead of being read with the finished one's.
   */
  const handOverThreadNotices = (taskId: string): void => {
    for (const link of repos.links.forTasks([taskId])) {
      const ref = link.kind === "t3_thread" ? parseJson<T3ThreadRef>(link.ref_json) : null;
      if (!ref) continue;
      const others = repos.links
        .byThread(ref.environmentId, ref.threadId)
        .map((l) => l.task_id)
        .filter((id) => id !== taskId);
      // In link order, which is the order the notification picked its task in.
      const byId = new Map(repos.tasks.getMany(others).map((t) => [t.id, t]));
      const open = others.find((id) => {
        const t = byId.get(id);
        return t && t.status !== "done" && t.archivedAt === null;
      });
      if (open) repos.notifications.reassignKeyPrefix(`thread:${ref.environmentId}:${ref.threadId}:`, taskId, open);
    }
  };

  /**
   * A finished or archived task has nothing left to act on, so what it put in the inbox is read. Done here, once per
   * write, because a task gets there by many routes (a move, a merge, closing, archiving, an epic finishing).
   * Only for tasks that were moved, closed or archived in this write, so a later touch of a Done task doesn't
   * quietly read something new, and skips a task notified in this same write: that one is news.
   */
  const readFinished = (p: Pending): void => {
    const fresh = new Set(p.notified.map((n) => n.taskId));
    const ids = [...p.finishing].filter((id) => !p.deletedTasks.has(id) && !fresh.has(id));
    if (ids.length === 0) return;
    const at = now().toISOString();
    for (const task of repos.tasks.getMany(ids)) {
      const finished = task.status === "done" || task.archivedAt !== null;
      if (finished) handOverThreadNotices(task.id);
      if (finished && repos.notifications.markTaskRead(task.id, at) > 0) {
        p.notificationsChanged = true;
      }
    }
  };

  /**
   * A dismissal lasts only while what it hid still stands. Once a changed task no longer raises a dismissed reason
   * in the dismissed state (the step was unblocked, the review moved on), its row goes, so the same state coming
   * back later (the step blocked again) is flagged afresh rather than matching a stale row. Dismissals of a link's
   * reasons are kept: a link's snapshot is a cache that is empty after a restore and until the next poll, and their
   * fingerprints (the head commit, the session's last activity) already tell one failure from the next.
   */
  const dropLapsedDismissals = (p: Pending): void => {
    const ids = [...p.tasks].filter((id) => !p.deletedTasks.has(id));
    const dismissals = repos.attentionDismissals.forTasks(ids);
    if (dismissals.size === 0) return;
    for (const { summary } of assembleSummaries(repos, repos.tasks.getMany([...dismissals.keys()])).values()) {
      const standing = new Set(summary.dismissedAttention.map((r) => r.key));
      for (const { key } of dismissals.get(summary.id) ?? []) {
        if (!isLinkReasonKey(key) && !standing.has(key)) repos.attentionDismissals.remove(summary.id, key);
      }
    }
  };

  const flush = (p: Pending): void => {
    const events: BoardEvent[] = [];
    for (const taskId of p.deletedTasks) events.push({ type: "task.deleted", taskId });
    for (const projectId of p.deletedProjects) events.push({ type: "project.deleted", projectId });
    for (const id of p.projects) {
      if (p.deletedProjects.has(id)) continue;
      const project = repos.projects.get(id);
      if (project) events.push({ type: "project.upserted", project });
    }
    // A card lists the status and title of the tasks it blocks or is blocked by, so those cards change with it.
    const changed = [...p.tasks].filter((id) => !p.deletedTasks.has(id));
    const upserts = [...new Set([...changed, ...repos.relations.neighbours(changed)])].filter(
      (id) => !p.deletedTasks.has(id),
    );
    for (const id of upserts) p.tasks.add(id);
    if (upserts.length > 0) {
      for (const { summary } of assembleSummaries(repos, repos.tasks.getMany(upserts)).values()) {
        events.push({ type: "task.upserted", task: summary }, { type: "task.detail_changed", taskId: summary.id });
        // An epic's detail lists its children's cards.
        if (summary.parent && !p.tasks.has(summary.parent.id)) p.details.add(summary.parent.id);
      }
    }
    for (const taskId of p.details) {
      if (!p.tasks.has(taskId) && !p.deletedTasks.has(taskId)) events.push({ type: "task.detail_changed", taskId });
    }
    if (p.labelColors) events.push({ type: "labels.colors_changed", labelColors: repos.labels.colors() });
    // Before sail.changed, which has windows refetch the schedules they show in it.
    if (p.timeZone) events.push({ type: "time_zone.changed", timeZone: p.timeZone });
    if (p.sail) events.push({ type: "sail.changed", sail: loadSailStatus(repos) });
    if (p.suggestions) events.push({ type: "suggestions.changed", open: repos.suggestions.openCount() });
    if (p.skills) events.push({ type: "skills.changed" });
    if (p.settings) events.push({ type: "settings.changed" });
    if (p.providers) {
      events.push({ type: "providers.changed", providers: storedProviderList(repos.settings.all().get("providers")) });
    }
    // A deleted task takes its notifications with it, which only matters when some of them were unread.
    if (p.notified.length > 0 || p.notificationsChanged || p.deletedTasks.size > 0) {
      const unread = unreadNotifications(repos, now());
      for (const notification of p.notified) {
        events.push({ type: "notification.created", notification, unread });
      }
      if (p.notified.length === 0 && (p.notificationsChanged || unread !== lastUnread)) {
        events.push({ type: "notifications.changed", unread });
      }
      lastUnread = unread;
    }
    for (const event of events) bus.publish(event);
  };

  const write: Core["write"] = (fn) => {
    if (pending) return fn(effectsFor(pending));
    const refused = deps.readOnly?.() ?? null;
    if (refused) throw new AppError("CONFLICT", refused);
    const p = nothingPending();
    pending = p;
    let result: ReturnType<typeof fn>;
    try {
      result = transaction(db, () => {
        const fx = effectsFor(p);
        const value = fn(fx);
        if (beforeCommitHooks.length > 0) {
          const tasks = [...new Set([...p.tasks, ...p.details])].filter((id) => !p.deletedTasks.has(id));
          for (const hook of beforeCommitHooks)
            hook(
              {
                tasks,
                replanned: [...p.replanned],
                workedOn: [...p.workedOn],
                projects: [...new Set([...p.projects, ...p.deletedProjects])],
                deletedTasks: [...p.deletedTasks],
              },
              fx,
            );
        }
        readFinished(p);
        dropLapsedDismissals(p);
        return value;
      });
      p.shared?.open.commit();
    } catch (error) {
      p.shared?.open.rollback();
      throw error;
    } finally {
      pending = null;
    }
    if (p.shared?.change.prompts) p.suggestions = true;
    flush(p);
    for (const hook of afterCommitHooks) hook();
    if (p.shared) deps.sharedChanged?.(p.shared.change);
    return result;
  };

  return {
    db,
    repos,
    server: server ?? {
      db,
      changes: repos.changes,
      sailSettings: repos.sailSettings,
      sailCustom: repos.sailCustom,
      skills: repos.skills,
      devices: repos.devices,
      connectors: repos.connectors,
      passkeys: repos.passkeys,
      settings: repos.settings,
      secrets: repos.secrets,
      write: (fn) => write(() => fn()),
      open: () => openTransaction(db),
      devicesChanged: () => bus.publish({ type: "devices.changed" }),
    },
    bus,
    t3Status: deps.t3Status,
    now,
    stamp() {
      lastStamp = Math.max(Date.now(), lastStamp);
      return new Date(lastStamp).toISOString();
    },
    write,
    announce(fn) {
      const p = nothingPending();
      fn(effectsFor(p));
      flush(p);
    },
    newId() {
      const id = supplied?.shift() ?? randomUUID();
      recording?.push(id);
      return id;
    },
    recordIds(fn) {
      const outer = recording;
      const ids: string[] = [];
      recording = ids;
      try {
        return { result: fn(), ids };
      } finally {
        recording = outer;
        outer?.push(...ids);
      }
    },
    withIds(ids, fn) {
      const outer = supplied;
      supplied = [...ids];
      try {
        return fn();
      } finally {
        supplied = outer;
      }
    },
    beforeCommit: (hook) => void beforeCommitHooks.push(hook),
    afterCommit: (hook) => void afterCommitHooks.push(hook),
  };
}

/**
 * Fractional key for placing an item among `ordered` siblings (which must exclude the item).
 * `beforeId` places it directly before that sibling, `afterId` directly after; neither appends.
 */
export function positionAmong(
  ordered: ReadonlyArray<{ id: string; position: string }>,
  place: { beforeId?: string | null; afterId?: string | null },
): string {
  const indexOf = (id: string) => {
    const index = ordered.findIndex((item) => item.id === id);
    if (index < 0) throw new AppError("VALIDATION", `Cannot place relative to ${id}: not a sibling in the target list`);
    return index;
  };
  let lo: string | null;
  let hi: string | null;
  if (place.beforeId) {
    const index = indexOf(place.beforeId);
    lo = ordered[index - 1]?.position ?? null;
    hi = ordered[index]!.position;
  } else if (place.afterId) {
    const index = indexOf(place.afterId);
    lo = ordered[index]!.position;
    hi = ordered[index + 1]?.position ?? null;
  } else {
    lo = ordered.at(-1)?.position ?? null;
    hi = null;
  }
  return generateKeyBetween(lo, hi);
}
