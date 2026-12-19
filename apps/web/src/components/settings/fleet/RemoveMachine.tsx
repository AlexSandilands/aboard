import type { Machine } from "@repo/contracts";
import { Button } from "~/components/ui/button";
import { useRemoveMachine } from "~/state/fleet";
import { removeMachineText } from "./fleet.logic";
import { Callout } from "./parts";

/** Asks before the board forgets a machine, on its card and in the Add machine window. */
export function RemoveMachineCallout({
  machine,
  onRemoved,
  onCancel,
}: {
  machine: Pick<Machine, "id" | "name" | "trust" | "updatesWithApp">;
  onRemoved?: () => void;
  onCancel: () => void;
}) {
  const remove = useRemoveMachine();
  return (
    <Callout tone="error">
      <p className="[overflow-wrap:anywhere]">
        <strong className="font-semibold">Remove {machine.name} from every board?</strong> {removeMachineText(machine)}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="destructive"
          disabled={remove.isPending}
          onClick={() => remove.mutate(machine.id, { onSuccess: onRemoved })}
        >
          Remove
        </Button>
        <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Callout>
  );
}
