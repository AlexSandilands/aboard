import type { T3ThreadStatus } from "@repo/contracts";

/** How the status of a T3 thread or an agent session looks, wherever one shows. */
export interface StatusLook {
  label: string;
  /** For the label. */
  colorClass: string;
  /** The dot's colour, or null for the spinner of one with an agent at work in it (`StatusMark`). */
  dotClass: string | null;
}

type Look = Omit<StatusLook, "label">;

/** One look per meaning, which threads and sessions share, in the theme's own colours as the card's glow is. */
export const STATUS_LOOK = {
  working: { colorClass: "text-primary", dotClass: null },
  needsUser: { colorClass: "text-warning-foreground", dotClass: "bg-warning" },
  failed: { colorClass: "text-error-foreground", dotClass: "bg-error" },
  done: { colorClass: "text-muted-foreground", dotClass: "bg-success" },
  /** Open, and not known to be doing anything. */
  quiet: { colorClass: "text-muted-foreground", dotClass: "bg-mark-faint-40" },
  /** In light a ring: a fill paler than `quiet` could not be seen. */
  unknown: {
    colorClass: "text-muted-foreground",
    dotClass: "bg-muted-foreground/20 light:border light:border-muted-foreground light:bg-transparent",
  },
} as const satisfies Record<string, Look>;

const THREAD_STATUS: Record<T3ThreadStatus, StatusLook> = {
  working: { label: "Working", ...STATUS_LOOK.working },
  // For its own subagents or monitors, so it is still at work.
  waiting: { label: "Waiting on its own work", ...STATUS_LOOK.working },
  input: { label: "Waiting for input", ...STATUS_LOOK.needsUser },
  approval: { label: "Waiting for approval", ...STATUS_LOOK.needsUser },
  failed: { label: "Failed", ...STATUS_LOOK.failed },
  done: { label: "Done", ...STATUS_LOOK.done },
  idle: { label: "Idle", ...STATUS_LOOK.quiet },
};

/** How one at work looks once its machine is offline: what it last said is out of date, so nothing spins. */
export const whileOffline = (look: StatusLook): StatusLook =>
  look.dotClass === null ? { label: `${look.label} when last seen`, ...STATUS_LOOK.unknown } : look;

export const threadStatusLook = (status: T3ThreadStatus): StatusLook => THREAD_STATUS[status];
