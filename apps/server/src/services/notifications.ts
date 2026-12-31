import { randomUUID } from "node:crypto";
import {
  notificationOn,
  SAIL_ACTOR,
  type InboxNotification,
  type NotificationKind,
  type NotificationList,
  type NotifyInput,
  type AgentSessionRef,
  type T3ThreadRef,
} from "@repo/contracts";
import { parseJson } from "../db/database.ts";
import type { Repos } from "../db/repos/index.ts";
import { notFound } from "../errors.ts";
import type { Core } from "./core.ts";
import { loadSettings } from "./settings.ts";

/** Notifications older than this are dropped. */
export const NOTIFICATION_RETENTION_DAYS = 30;
/** Read notifications stay in the list, dimmed, this long after being read; unread ones until they are pruned. */
export const READ_VISIBLE_DAYS = 7;
/**
 * Kinds whose key is the only record of what the user was told, so an unresolved one is kept past the retention, out of
 * sight: without it the same tasks would be told of again.
 */
const KEPT_WHILE_OPEN: readonly NotificationKind[] = ["start_request"];
const LIST_LIMIT = 100;

const daysAgo = (now: Date, days: number): string => new Date(now.getTime() - days * 86_400_000).toISOString();
const cutoff = (now: Date): string => daysAgo(now, NOTIFICATION_RETENTION_DAYS);

/**
 * Activity by anyone but Sail on a task ends the quiet period a "gone quiet" notice told the user about, so the
 * notice is read (every route that adds a logbook_entries row calls this). True when something was read.
 */
export function endQuietNotice(repos: Repos, taskId: string, actor: string, at: string): boolean {
  return actor !== SAIL_ACTOR && repos.notifications.markTaskKindRead(taskId, "task_quiet", at) > 0;
}

/** How many notifications are unread, among those kept. Also what the SSE events carry. */
export const unreadNotifications = (repos: Repos, now: Date): number => repos.notifications.unread(cutoff(now));

/** What `resolve` marks read: notifications by dedupe-key prefix, or a task's of one kind. */
export type ResolveMatch = { keyPrefix: string } | { taskId: string; kind: NotificationKind };

/** The attention inbox (docs/features/notifications.md). Producers call `notify`; the rest serves the inbox. */
export interface NotificationsService {
  /**
   * Records a state change for the inbox, unless its group is switched off or its dedupe key already has one (null
   * then). Joins an open write, so a producer's change and its notification commit together.
   */
  notify(input: NotifyInput): InboxNotification | null;
  /** Whether a notification with this dedupe key exists (read or not), so a producer can skip `notify`'s write. */
  has(dedupeKey: string): boolean;
  /** The dedupe key of the newest notification that starts with `prefix` and isn't resolved, read or not. */
  openKey(prefix: string): string | null;
  /** Gives a notification another dedupe key: it stays as it is, read or not, and stands for something else. */
  rekey(from: string, to: string): void;
  /** Newest first, with the unread count across all of them (not just this page). */
  list(opts?: { kind?: NotificationKind; unread?: boolean; idStart?: string; limit?: number }): NotificationList;
  /** How many of these kinds the inbox has unread, about one task or in all. */
  unreadOf(kinds: readonly NotificationKind[], taskId?: string | null): number;
  markRead(id: string): InboxNotification;
  /** Those of the `but` kinds stay unread. */
  markAllRead(but?: readonly NotificationKind[]): number;
  /** Marks the unread notifications about one task read, for when its panel is opened. Returns how many changed. */
  markTaskRead(taskId: string, but?: readonly NotificationKind[]): number;
  /**
   * Marks read what its cause no longer stands behind: a producer calls it when the thing it told the user about
   * has resolved (the thread moved on, the checks passed, the request was cleared). Matches by dedupe-key prefix,
   * or by task and kind. Joins an open write; returns how many changed.
   */
  resolve(match: ResolveMatch): number;
}

export function createNotificationsService(
  core: Core,
  deps: {
    /**
     * Every notification asked for, before this server's own switches decide: a runner passes them to its board,
     * whose switches are the ones that count (fleet.md#sail-on-the-machine).
     */
    raised?: (input: NotifyInput) => void;
    /** Every resolve, with how many it marked read here: a runner passes them to its board too. */
    resolved?: (match: ResolveMatch, changed: number) => void;
  } = {},
): NotificationsService {
  const { repos } = core;

  const list: NotificationsService["list"] = (opts = {}) => {
    const now = core.now();
    return {
      items: repos.notifications.list({
        since: cutoff(now),
        readSince: daysAgo(now, READ_VISIBLE_DAYS),
        ...(opts.kind ? { kind: opts.kind } : {}),
        ...(opts.unread ? { unread: true } : {}),
        ...(opts.idStart ? { idStart: opts.idStart } : {}),
        limit: opts.limit ?? LIST_LIMIT,
      }),
      unread: unreadNotifications(repos, now),
    };
  };

  return {
    notify(input) {
      deps.raised?.(input);
      if (!notificationOn(loadSettings(repos).notifications, input.kind)) return null;
      return core.write((fx) => {
        const now = core.now();
        // Pruned here rather than on a timer: nothing is added without passing through, and reads skip old rows.
        repos.notifications.prune(cutoff(now), KEPT_WHILE_OPEN);
        if (repos.notifications.hasKey(input.dedupeKey)) return null;
        const notification: InboxNotification = {
          id: randomUUID(),
          kind: input.kind,
          // A runner's runs are of its board's tasks, which it keeps no copy of (ADR 0042): the notice goes up with the
          // task (`raised`), and its own inbox names none.
          taskId: input.taskId && repos.tasks.getAny(input.taskId) ? input.taskId : null,
          ...(input.tasks ? { tasks: input.tasks } : {}),
          title: input.title,
          body: input.body,
          createdAt: now.toISOString(),
          readAt: null,
        };
        repos.notifications.insert(notification, input.dedupeKey);
        fx.notified(notification);
        return notification;
      });
    },

    list,
    unreadOf: (kinds, taskId = null) => repos.notifications.unreadOf(kinds, cutoff(core.now()), taskId),

    has: (dedupeKey) => repos.notifications.hasKey(dedupeKey),
    openKey: (prefix) => repos.notifications.openKey(prefix),
    rekey: (from, to) => core.write(() => repos.notifications.rekey(from, to)),

    markRead(id) {
      return core.write((fx) => {
        const existing = repos.notifications.get(id);
        if (!existing) throw notFound("Notification", id);
        if (!repos.notifications.markRead(id, core.now().toISOString())) return existing;
        fx.notificationsChanged();
        return repos.notifications.get(id)!;
      });
    },

    markAllRead(but = []) {
      return core.write((fx) => {
        const changed = repos.notifications.markAllRead(core.now().toISOString(), but);
        if (changed > 0) fx.notificationsChanged();
        return changed;
      });
    },

    resolve(match) {
      return core.write((fx) => {
        const at = core.now().toISOString();
        const changed =
          "keyPrefix" in match
            ? repos.notifications.markKeyPrefixRead(match.keyPrefix, at)
            : repos.notifications.markTaskKindRead(match.taskId, match.kind, at);
        if (changed > 0) fx.notificationsChanged();
        deps.resolved?.(match, changed);
        return changed;
      });
    },

    markTaskRead(taskId, but = []) {
      return core.write((fx) => {
        const at = core.now().toISOString();
        let changed = repos.notifications.markTaskRead(taskId, at, but);
        // A thread or session several tasks share notifies once, under the first of them: opening any of them has seen it.
        for (const link of repos.links.forTasks([taskId])) {
          const ref = link.kind === "t3_thread" ? parseJson<T3ThreadRef>(link.ref_json) : null;
          if (ref) changed += repos.notifications.markKeyPrefixSeen(`thread:${ref.environmentId}:${ref.threadId}:`, at);
          const session = link.kind === "agent_session" ? parseJson<AgentSessionRef>(link.ref_json) : null;
          if (session)
            changed += repos.notifications.markKeyPrefixSeen(`session:${session.harness}:${session.sessionId}:`, at);
        }
        if (changed > 0) fx.notificationsChanged();
        return changed;
      });
    },
  };
}
