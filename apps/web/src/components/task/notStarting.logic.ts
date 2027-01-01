import { needsApproval, SAIL_START_PLANNED, type NotStarting, type TaskDetail } from "@repo/contracts";
import type { SettingsTarget } from "~/components/settings/shell/settingsIndex.logic";

type FlaggedTask = Pick<TaskDetail, "kind" | "manual" | "archivedAt" | "status" | "sail" | "gate">;

/** Whether to ask why Sail isn't starting the task: only one it may start, and not while the panel asks for approval. */
export const asksWhyNotStarting = (task: FlaggedTask): boolean =>
  task.kind !== "epic" &&
  !task.manual &&
  task.archivedAt === null &&
  task.status === "planned" &&
  task.sail === true &&
  !needsApproval(task);

export type NotStartingAction =
  | { kind: "settings"; label: string; target: SettingsTarget }
  | { kind: "unlink"; label: string; linkId: string }
  | { kind: "retry"; label: string; runId: string };

const SETTINGS: Record<NonNullable<NotStarting["setting"]>, NotStartingAction> = {
  pause_sail: { kind: "settings", label: "Open Pause Sail", target: "sail.automations.pause-sail" },
  start_planned: {
    kind: "settings",
    label: "Open Start planned tasks",
    target: `sail.automations.${SAIL_START_PLANNED}`,
  },
};

/** What the user can do about a reason, as words and a button that go after it. */
export function notStartingHelp(why: NotStarting): { text: string | null; action: NotStartingAction | null } {
  switch (why.about) {
    case "sail":
      return { text: null, action: why.setting ? SETTINGS[why.setting] : null };
    case "attempt":
      return why.runId
        ? { text: null, action: { kind: "retry", label: "Try again", runId: why.runId } }
        : { text: "To have it try again, move the task to Backlog and back to Planned.", action: null };
    case "working":
      return { text: "Sail starts the task once that is done.", action: null };
    case "unsure":
      return {
        text: "If it is done, close it or unlink it from the task.",
        action: why.linkId ? { kind: "unlink", label: "Unlink it", linkId: why.linkId } : null,
      };
    case "room":
      return { text: "Sail starts the task once there is room.", action: null };
    case "task":
    case "machine":
      return { text: null, action: null };
  }
}
