import { z } from "zod";

// The attention inbox and desktop notifications (docs/features/notifications.md).

/** What a notification is about; settings has a switch per group of kinds (NOTIFICATION_KIND_SWITCH). */
export const NotificationKind = z.enum([
  "thread_waiting",
  "session_waiting",
  "thread_waited",
  "task_quiet",
  "task_unblocked",
  "pr_checks_failing",
  "pr_changes_requested",
  "pr_ready",
  "review_finished",
  "sail_failed",
  "sail_notice",
  "suggestion",
  "agent_request",
  "automation_draft",
  "start_request",
  "yes_passed_on",
  "backup_notice",
  "cortex_update",
]);
export type NotificationKind = z.infer<typeof NotificationKind>;

/** The inbox filter's chips: related kinds share one, so the row stays short however many kinds there are. */
export const NOTIFICATION_GROUPS = [
  "agents",
  "tasks",
  "prs",
  "reviews",
  "sail",
  "suggestions",
  "backup",
  "updates",
] as const;
export type NotificationGroup = (typeof NOTIFICATION_GROUPS)[number];

export const NOTIFICATION_GROUP_LABELS: Record<NotificationGroup, string> = {
  agents: "Agents",
  tasks: "Tasks",
  prs: "PRs",
  reviews: "Reviews",
  sail: "Sail",
  suggestions: "Suggestions",
  backup: "Backup",
  updates: "Updates",
};

/** Exhaustive on purpose: a new kind has to pick its group. */
export const NOTIFICATION_KIND_GROUP: Record<NotificationKind, NotificationGroup> = {
  thread_waiting: "agents",
  session_waiting: "agents",
  thread_waited: "agents",
  agent_request: "agents",
  task_quiet: "tasks",
  task_unblocked: "tasks",
  pr_checks_failing: "prs",
  pr_changes_requested: "prs",
  pr_ready: "prs",
  review_finished: "reviews",
  sail_failed: "sail",
  sail_notice: "sail",
  automation_draft: "sail",
  start_request: "sail",
  yes_passed_on: "sail",
  suggestion: "suggestions",
  backup_notice: "backup",
  cortex_update: "updates",
};

/** One of several tasks a notification is about, as it was then: it may have been renamed, moved or deleted since. */
export const NotifiedTask = z.object({ id: z.string(), label: z.string(), title: z.string() });
export type NotifiedTask = z.infer<typeof NotifiedTask>;

export const InboxNotification = z.object({
  id: z.string(),
  kind: NotificationKind,
  taskId: z.string().nullable(),
  /** All the tasks of one about several, which has no `taskId`: opening it lists them. */
  tasks: z.array(NotifiedTask).optional(),
  /** The headline, e.g. "Checks failing on #12". */
  title: z.string(),
  /** The task (`#81 Title`) and any detail. */
  body: z.string(),
  createdAt: z.string(),
  /** Null while unread. */
  readAt: z.string().nullable(),
});
export type InboxNotification = z.infer<typeof InboxNotification>;

/** `GET /api/notifications`: newest first, and how many are unread across all of them. */
export const NotificationList = z.object({ items: z.array(InboxNotification), unread: z.number().int().min(0) });
export type NotificationList = z.infer<typeof NotificationList>;

/** What a producer hands to `notify()`. */
export interface NotifyInput {
  kind: NotificationKind;
  taskId?: string | null;
  tasks?: NotifiedTask[];
  title: string;
  body: string;
  /** Changes exactly when the state does; a second notify with the same key is dropped. */
  dedupeKey: string;
}

/** The groups of kinds someone might want on or off (Settings › General › Notifications). */
export const NotificationSwitch = z.enum(["needs_you", "pull_requests", "sail_trouble", "quiet", "news"]);
export type NotificationSwitch = z.infer<typeof NotificationSwitch>;

export const NOTIFICATION_SWITCHES: ReadonlyArray<{ id: NotificationSwitch; label: string; description: string }> = [
  {
    id: "needs_you",
    label: "An agent needs you",
    description: "It's waiting on you, asks for something, or its review got stuck.",
  },
  {
    id: "pull_requests",
    label: "Pull requests",
    description: "Checks fail, someone asks for changes, or one is ready for your approval.",
  },
  { id: "sail_trouble", label: "Sail ran into trouble", description: "A run failed, or it gave up on something." },
  {
    id: "quiet",
    label: "Work has gone quiet",
    description: "Nothing has happened on an In Progress task for a day.",
  },
  {
    id: "news",
    label: "Other news",
    description: "A task is no longer blocked, and other updates from Sail. Nothing to act on.",
  },
];

/** The switch each kind follows; null is always told. Exhaustive on purpose: a new kind has to pick one. */
export const NOTIFICATION_KIND_SWITCH: Record<NotificationKind, NotificationSwitch | null> = {
  thread_waiting: "needs_you",
  session_waiting: "needs_you",
  thread_waited: "needs_you",
  agent_request: "needs_you",
  review_finished: "needs_you",
  suggestion: "needs_you",
  automation_draft: "needs_you",
  start_request: "needs_you",
  pr_checks_failing: "pull_requests",
  pr_changes_requested: "pull_requests",
  pr_ready: "pull_requests",
  sail_failed: "sail_trouble",
  task_quiet: "quiet",
  task_unblocked: "news",
  sail_notice: "news",
  // What the user hears of an approval an agent gave in their name (ADR 0056), which nothing else would tell them of.
  yes_passed_on: null,
  // Rare, and about the only copy of the user's data.
  backup_notice: null,
  // An update the owner started and that didn't happen, maybe long after they left the page.
  cortex_update: null,
};

/** A switch per group. */
export const NotificationSettings = z.object({
  switches: z.record(NotificationSwitch, z.boolean()),
});
export type NotificationSettings = z.infer<typeof NotificationSettings>;

/** What the user is told about unless they switch it off: only what needs them. */
export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  switches: { needs_you: true, pull_requests: true, sail_trouble: true, quiet: true, news: false },
};

/** Whether a kind is told about at all: off is no pop-up and nothing in the inbox. */
export function notificationOn(settings: NotificationSettings, kind: NotificationKind): boolean {
  const by = NOTIFICATION_KIND_SWITCH[kind];
  return by === null || settings.switches[by];
}

export const UpdateNotificationSettingsInput = z.object({
  switches: z.partialRecord(NotificationSwitch, z.boolean()).optional(),
});
export type UpdateNotificationSettingsInput = z.infer<typeof UpdateNotificationSettingsInput>;

/** Largest number the taskbar badge shows; more reads "9+". */
export const BADGE_MAX = 9;

/** The text on a count badge ("3", "9+"), or null at zero. */
export function badgeText(count: number): string | null {
  if (count <= 0) return null;
  return count > BADGE_MAX ? `${BADGE_MAX}+` : String(count);
}
