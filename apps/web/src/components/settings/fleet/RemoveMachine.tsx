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
        <strong className="font-semibold">Remove {machine.name}?</strong> The board unpairs from it and forgets it. The
        runner stays installed there; to remove that too, run{" "}
        <code className="font-mono text-xs">{SERVER_LAUNCHER_NAME} service uninstall</code> on the machine.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          variant="destructive"
          disabled={remove.isPending}
          onClick={() => remove.mutate(machine.id, { onSuccess: onRemoved })}
        >
          Remove {machine.name}
        </Button>
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}
