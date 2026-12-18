import { SERVER_LAUNCHER_NAME, type Machine } from "@repo/contracts";
import { Button } from "~/components/ui/button";
import { useRemoveMachine } from "~/state/fleet";
import { Callout } from "./parts";

/** Asks before the board forgets a machine, on its card and in the Add machine window. */
export function RemoveMachineCallout({
  machine,
  onRemoved,
  onCancel,
}: {
  machine: Pick<Machine, "id" | "name">;
  onRemoved?: () => void;
  onCancel: () => void;
}) {
  const remove = useRemoveMachine();
  return (
    <Callout tone="error">
      <p>
        <strong className="font-semibold">Remove {machine.name} from every board?</strong> The runner stays installed;
        to remove it, run <code className="font-mono text-xs">{SERVER_LAUNCHER_NAME} service uninstall</code> there.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="destructive"
          disabled={remove.isPending}
          onClick={() => remove.mutate(machine.id, { onSuccess: onRemoved })}
        >
          Remove {machine.name}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}
