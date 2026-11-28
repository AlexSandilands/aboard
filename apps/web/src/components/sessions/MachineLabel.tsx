import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";

/**
 * Where something ran, when that's a connected machine rather than this board: "on Engine". Used on session and T3
 * thread rows and, with its own tooltip, on Autopilot run rows.
 */
export function MachineLabel({ name, title, className }: { name: string; title?: string; className?: string }) {
  return (
    <Badge
      variant="outline"
      size="sm"
      className={cn("max-w-32 truncate", className)}
      title={title ?? `Runs on ${name}`}
    >
      on {name}
    </Badge>
  );
}
