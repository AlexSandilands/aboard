import type { BoardEvent } from "@repo/contracts";

/** What an event says the latest of. Each says all there is to say, so an earlier one of the same is of no use. */
function subject(event: BoardEvent): string {
  switch (event.type) {
    case "task.upserted":
      return `task:${event.task.id}`;
    case "task.deleted":
      return `task:${event.taskId}`;
    case "task.detail_changed":
      return `detail:${event.taskId}`;
    case "project.upserted":
      return `project:${event.project.id}`;
    case "project.deleted":
      return `project:${event.projectId}`;
    default:
      return event.type;
  }
}

/**
 * How a stream that was lost left things: `blink` for one that came back at once, `offline` for a longer time, after
 * which anything may have changed.
 */
export type Gap = "blink" | "offline";

/** The events a hidden page hasn't acted on yet: the last of each subject, so hours of them take little room. */
export class MissedEvents {
  private readonly events = new Map<string, BoardEvent>();
  private gap: Gap | null = null;

  hold(event: BoardEvent): void {
    const key = subject(event);
    // Its place is that of the last one: a lane archived and brought back is followed by its tasks.
    this.events.delete(key);
    this.events.set(key, event);
  }

  /**
   * The stream was down, so there may be others: everything is read again, and what was held is old. A restored backup
   * changed also what no event covers, which a blink doesn't read again.
   */
  lost(gap: Gap): void {
    if (this.gap !== "offline") this.gap = this.events.has("board.reset") ? "offline" : gap;
    this.events.clear();
  }

  /** What to act on now that the page is shown, once. */
  take(): { events: BoardEvent[]; gap: Gap | null } {
    const taken = { events: [...this.events.values()], gap: this.gap };
    this.events.clear();
    this.gap = null;
    return taken;
  }
}
