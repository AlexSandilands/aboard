import {
  badgeText,
  type DesktopNotification,
  howToStop,
  type ManageAsk,
  NOTIFICATION_GROUPS,
  NOTIFICATION_KIND_GROUP,
  type InboxNotification,
  type NotificationGroup,
  type NotificationList,
  type NotifiedTask,
  taskLabel,
  type TaskSummary,
} from "@repo/contracts";
import type { SettingsTarget } from "~/components/settings/shell/settingsIndex.logic";

/** The inbox keeps this many in the cache, the same as the server's default page. */
const INBOX_LIMIT = 100;

/** A notification the server just made, at the top of the cached inbox. The server's count replaces ours. */
export function withCreated(list: NotificationList, created: InboxNotification, unread: number): NotificationList {
  if (list.items.some((n) => n.id === created.id)) return { ...list, unread };
  return { items: [created, ...list.items].slice(0, INBOX_LIMIT), unread };
}

/** The inbox narrowed to one group of kinds; null shows everything. */
export function filterByGroup(
  items: ReadonlyArray<InboxNotification>,
  group: NotificationGroup | null,
): InboxNotification[] {
  return group ? items.filter((n) => NOTIFICATION_KIND_GROUP[n.kind] === group) : [...items];
}

/** The groups present in the inbox, in the chips' fixed order, so the filter only offers what there is to see. */
export function groupsPresent(items: ReadonlyArray<InboxNotification>): NotificationGroup[] {
  const present = new Set(items.map((n) => NOTIFICATION_KIND_GROUP[n.kind]));
  return NOTIFICATION_GROUPS.filter((g) => present.has(g));
}

/** What opening a notification shows. */
export type NotificationTarget =
  | { open: "task"; taskId: string }
  | { open: "settings"; target: SettingsTarget }
  | { open: "start_tasks" }
  | { open: "approved_tasks"; tasks: NotifiedTask[] }
  | null;

/** Where a notification leads, from the bell and from its pop-up alike; null when there is nothing to show for it. */
export function notificationTarget({
  taskId,
  kind,
  tasks,
}: Pick<InboxNotification, "taskId" | "kind" | "tasks">): NotificationTarget {
  if (taskId) return { open: "task", taskId };
  switch (kind) {
    case "start_request":
      return { open: "start_tasks" };
    case "suggestion":
      return { open: "settings", target: "tasks.suggestions" };
    // The section lists the drafts waiting, each with a link to its import page.
    case "automation_draft":
    case "pr_ready":
      return { open: "settings", target: "sail.automations.needs-you" };
    // One whose only task was deleted since names none: then where the machine that passed on the yes is let or stopped.
    case "yes_passed_on":
      return tasks ? { open: "approved_tasks", tasks } : { open: "settings", target: "server.fleet" };
    case "cortex_update":
      return { open: "settings", target: "server.updates" };
    case "backup_notice":
      return { open: "settings", target: "backups" };
    default:
      return null;
  }
}

export interface ApprovedRow {
  id: string;
  label: string;
  title: string;
  /** What the owner does if the yes wasn't theirs, by where the task is now. */
  advice: string;
}

/**
 * The tasks of a yes to several that an agent passed on: every one the notification named, as the board has it now, or by
 * the name it had when it isn't on the board any more. None is left out, as this is where the owner checks them.
 */
export function approvedRows(tasks: readonly NotifiedTask[], board: readonly TaskSummary[]): ApprovedRow[] {
  const now = new Map(board.map((task) => [task.id, task]));
  return tasks.map(({ id, label, title }) => {
    const task = now.get(id);
    if (!task) return { id, label, title, advice: "It isn't on this board any more." };
    const stop = howToStop(task);
    return {
      id,
      label: taskLabel(task),
      title: task.title,
      advice: stop ? `To stop it, ${stop}.` : "It is finished or archived.",
    };
  });
}

/**
 * The notification a clicked pop-up stands for: the cached inbox's, else what marking it read answered with, as the inbox
 * holds only the newest and may not be loaded. Null when neither has it.
 */
export async function poppedUp(
  id: string,
  items: readonly InboxNotification[] | undefined,
  marked: Promise<InboxNotification>,
): Promise<InboxNotification | null> {
  const answered = marked.catch(() => null);
  return items?.find((n) => n.id === id) ?? (await answered);
}

/** "1 unread notification", read aloud for the bell and the taskbar overlay. */
export function unreadDescription(count: number): string {
  return count === 1 ? "1 unread notification" : `${count} unread notifications`;
}

/** What the bell's badge says: the count, "9+" past nine, nothing at zero. */
export const bellText = badgeText;

/** An ask to manage Cortex, once however often it is read: a device asks again only after it was answered. */
const askKey = ({ id, askedAt }: ManageAsk): string => `${id} ${askedAt}`;

/**
 * The asks to pop up for, and those now known. `known` is null until the first read: what waited before this page opened
 * is in the bell, as with notifications.
 */
export function newAsks(
  known: ReadonlySet<string> | null,
  asks: readonly ManageAsk[],
): { fresh: ManageAsk[]; known: ReadonlySet<string> } {
  return { fresh: known ? asks.filter((ask) => !known.has(askKey(ask))) : [], known: new Set(asks.map(askKey)) };
}

/** What an ask's pop-up says. A click opens where it is answered. */
export const askPopup = (ask: ManageAsk): DesktopNotification => ({
  id: `manage-ask ${askKey(ask)}`,
  title: `${ask.name} asks to manage Cortex`,
  body: "Only allow it if this is you.",
  taskId: null,
  settingsTarget: "server.devices" satisfies SettingsTarget,
});

export type DeliveryTarget = "desktop" | "browser";

export interface DeliveryContext {
  /** Running inside the desktop app (the preload bridge exists). */
  desktop: boolean;
  /** This window is the one the user is looking at. */
  focused: boolean;
  /** This tab is the one browser notifications come from. */
  deliveringTab: boolean;
  permission: PopupPermission;
  /** The Pop-ups switch of this device. */
  popups: boolean;
}

/** What the browser says of pop-ups. `insecure`: it only allows them on https or localhost, and says "denied" there. */
export type PopupPermission = NotificationPermission | "unsupported" | "insecure";

/**
 * Where an OS popup for a new notification should show, if anywhere. Nothing pops up with this device's switch off, or while the user is looking at the
 * board (the bell has it). The desktop app uses the shell; a browser tab uses the Notification API once permitted,
 * and only the one delivering tab does, so several tabs don't each pop up the same thing.
 */
export function deliveryTarget(c: DeliveryContext): DeliveryTarget | null {
  if (!c.popups || c.focused) return null;
  if (c.desktop) return "desktop";
  return c.deliveringTab && c.permission === "granted" ? "browser" : null;
}

/** The Pop-ups row: on only when pop-ups really show, and what to do when the browser stands in the way. */
export function popupsView({
  desktop,
  permission,
  popups,
}: Pick<DeliveryContext, "desktop" | "permission" | "popups">): {
  on: boolean;
  /** Nothing the switch could do. */
  disabled: boolean;
  /** Switching it on asks the browser first. */
  asks: boolean;
  note: string | null;
} {
  const plain = { on: popups, disabled: false, asks: false, note: null };
  if (desktop) return plain;
  switch (permission) {
    case "granted":
      return plain;
    case "default":
      return {
        on: false,
        disabled: false,
        asks: true,
        note: "Switch it on and your browser asks whether to allow them.",
      };
    case "denied":
      return {
        on: false,
        disabled: true,
        asks: false,
        note: "Your browser blocks them. Click the icon left of the address, allow notifications, then reload.",
      };
    case "insecure":
      return { on: false, disabled: true, asks: false, note: "Browsers only show them on an https address." };
    case "unsupported":
      return { on: false, disabled: true, asks: false, note: "This browser can't show them." };
  }
}

// ── Which tab delivers ───────────────────────────────────────────────────

/**
 * Tabs agree on one deliverer by announcing focus: the tab used last delivers, as the one the user is likely to come
 * back to. With none announced yet, the tab holding the Web Lock does.
 */
export interface TabState {
  current: string | null;
}

export interface TabMessage {
  type: "focus" | "bye" | "current" | "hello";
  tab: string;
}

export function reduceTabs(state: TabState, message: TabMessage): TabState {
  switch (message.type) {
    case "focus":
      return { current: message.tab };
    case "current":
      return state.current === null ? { current: message.tab } : state;
    case "bye":
      return state.current === message.tab ? { current: null } : state;
    case "hello":
      return state;
  }
}

export function isDeliveringTab(state: TabState, me: string, holdsLock: boolean): boolean {
  return state.current === me || (state.current === null && holdsLock);
}
