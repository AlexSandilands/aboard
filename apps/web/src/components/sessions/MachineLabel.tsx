import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { useMachineColor } from "~/state/fleet";
import { machineTone } from "./machineTone";
import { machineLabelText } from "./sessions.logic";

/**
 * Where something ran, when that's a connected machine rather than this board: "on Engine", or "on Engine · aboard"
 * with the folder it used there (its last segment; the full path is in the tooltip). Used on session and T3 thread
 * rows and, with its own tooltip, on Sail run rows. In the machine's colour, like its letter on a task card's number.
 */
export function MachineLabel({
  machineId,
  name,
  folder,
  title,
  className,
}: {
  /** Left out where only the name was kept; null for what isn't a machine of the board's. */
  machineId?: string | null;
  name: string;
  folder?: string | null | undefined;
  title?: string;
  className?: string;
}) {
  const tone = machineTone(useMachineColor(machineId, name));
  const where = title ?? `Runs on ${name}`;
  return (
    <Badge
      // Secondary, not outline: outline sets its own fill in dark mode, which would hide the machine's colour.
      variant="secondary"
      size="sm"
      // The badge centres its content and won't shrink: a long folder is cut at its end, with the tooltip for the rest.
      className={cn(folder ? "max-w-48" : "max-w-32", "min-w-0 shrink justify-start", tone.fill, tone.ink, className)}
      style={tone.style}
      title={folder ? `${where}, in ${folder}` : where}
    >
      <span className="truncate">{machineLabelText(name, folder)}</span>
    </Badge>
  );
}
