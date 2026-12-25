import { HistoryIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { useRunsWindow } from "~/state/runsWindow";

/** Opens the run history of an automation in its window, filtered to `project` when given. */
export function RunHistoryLink({
  automation,
  project,
  label = "View all runs",
  size = "sm",
}: {
  automation: string;
  project?: string;
  label?: string;
  /** "xs" in a section heading, like the other heading actions; "compact" in the board's popover. */
  size?: "xs" | "sm" | "compact";
}) {
  return (
    <Button
      size={size}
      variant="outline"
      onClick={() => useRunsWindow.getState().show(automation, project ? { project } : {})}
    >
      <HistoryIcon />
      {label}
    </Button>
  );
}
