import type { Machine } from "@repo/contracts";
import { useEffect, useMemo } from "react";
import { useThisComputerInstanceId } from "~/components/settings/fleet/ThisComputerRow";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { useNow } from "~/hooks/useNow";
import { cn } from "~/lib/utils";
import { useFleet } from "~/state/fleet";
import { machineOptions, noMachineText, shownMachine, type MachineFilter } from "./machinePicker.logic";

export interface MachinePickerProps {
  /** The machine chosen; null until one is. The picker sets it to its default, and to null when none can be chosen. */
  value: string | null;
  onChange: (machineId: string | null) => void;
  /** Why a connected machine can't be chosen for this ("No checkout of aboard"); null when it can. */
  unavailable?: MachineFilter;
  /** The machines to choose from, when the caller has them; else the board's Fleet. */
  machines?: readonly Machine[];
  /** What the select is for, read out to a screen reader. */
  label?: string;
  size?: "sm" | "default";
  disabled?: boolean;
  className?: string;
}

/**
 * A select of the board's machines for work that runs on one without a task. Offline, out-of-date and filtered-out
 * machines are listed but can't be chosen, each with why; it starts on this computer in the desktop app, else the
 * first machine that can take the work, and says so in its place when none can.
 */
export function MachinePicker({
  value,
  onChange,
  unavailable,
  machines: given,
  label = "Machine",
  size = "sm",
  disabled,
  className,
}: MachinePickerProps) {
  const fleet = useFleet(given === undefined);
  const thisComputer = useThisComputerInstanceId();
  // "Offline since …" names a time, so it needn't tick often.
  const now = useNow(60_000);
  const machines = given ?? fleet.data?.machines;
  const options = useMemo(
    () => (machines ? machineOptions(machines, { thisComputer, unavailable, now }) : null),
    [machines, thisComputer, unavailable, now],
  );
  const shown = options ? shownMachine(value, options) : value;

  // The parent holds the choice: hand it the default, or the fallback once its machine can't be chosen any more.
  useEffect(() => {
    if (options && shown !== value) onChange(shown);
  }, [options, shown, value, onChange]);

  if (!options) {
    if (fleet.error) {
      return (
        <p className={cn("text-destructive text-xs", className)}>
          Couldn't list the machines: {fleet.error instanceof Error ? fleet.error.message : String(fleet.error)}
        </p>
      );
    }
    return (
      <span className={cn("inline-flex items-center gap-1.5 text-muted-foreground text-xs", className)}>
        <Spinner className="size-3" /> Loading machines…
      </span>
    );
  }

  const none = noMachineText(options);
  if (none) return <p className={cn("text-muted-foreground text-xs", className)}>{none}</p>;

  return (
    <Select<string>
      items={options.map((option) => ({ value: option.id, label: option.name }))}
      value={shown}
      onValueChange={(next) => onChange(next ?? null)}
      disabled={disabled}
    >
      <SelectTrigger size={size} aria-label={label} className={cn("sm:w-64", className)}>
        <SelectValue placeholder="Choose a machine" />
      </SelectTrigger>
      <SelectPopup>
        {options.map((option) => (
          <SelectItem key={option.id} value={option.id} disabled={option.reason !== null}>
            <span className="flex min-w-0 items-baseline justify-between gap-3">
              <span className="truncate">
                {option.name}
                {option.here ? <span className="text-muted-foreground"> · this computer</span> : null}
              </span>
              {option.reason ? <span className="shrink-0 text-muted-foreground text-xs">{option.reason}</span> : null}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
