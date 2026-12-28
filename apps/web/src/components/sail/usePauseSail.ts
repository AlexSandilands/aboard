import { useSailMachines } from "~/state/sailFleet";
import { useSetSailPaused } from "~/state/mutations";
import { useSailOverview, useSailStatus } from "~/state/queries";
import { pauseDeliveryText } from "./fleet.logic";

/**
 * Pause Sail, for the top bar's button and the phone's sidebar. `shown` is false while there are no automations to pause.
 * `delivery` names the machines that haven't got the pause yet, and so may still start runs.
 */
export function usePauseSail() {
  const overview = useSailOverview();
  const paused = useSailStatus()?.paused ?? false;
  const { mutate } = useSetSailPaused();
  // Only read while paused: then it says which connected machines haven't got Pause Sail yet.
  const machines = useSailMachines(paused).data ?? [];
  return {
    shown: paused || (overview.data?.automations.length ?? 0) > 0,
    paused,
    delivery: paused ? pauseDeliveryText(machines, paused) : null,
    toggle: () => mutate(!paused),
  };
}
