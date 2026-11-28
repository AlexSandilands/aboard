import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { MACHINE_FILL, MACHINE_INK } from "./machineTone";
import { machineLabelText } from "./sessions.logic";

/**
 * Where something ran, when that's a connected machine rather than this board: "on Engine", or "on Engine · aboard"
 * with the folder it used there (its last segment; the full path is in the tooltip). Used on session and T3 thread
 * rows and, with its own tooltip, on Autopilot run rows. Violet like the machine letter on a task card's number.
 */
export function MachineLabel({
  name,
  folder,
  title,
  className,
}: {
  name: string;
  folder?: string | null | undefined;
  title?: string;
  className?: string;
}) {
  const where = title ?? `Runs on ${name}`;
  return (
    <Badge
      // Secondary, not outline: outline sets its own fill in dark mode, which would hide the machine's violet.
      variant="secondary"
      size="sm"
      // The badge centres its content and won't shrink: a long folder is cut at its end, with the tooltip for the rest.
      className={cn(
        folder ? "max-w-48" : "max-w-32",
        "min-w-0 shrink justify-start",
        MACHINE_FILL,
        MACHINE_INK,
        className,
      )}
      title={folder ? `${where}, in ${folder}` : where}
    >
      <span className="truncate">{machineLabelText(name, folder)}</span>
    </Badge>
  );
}
