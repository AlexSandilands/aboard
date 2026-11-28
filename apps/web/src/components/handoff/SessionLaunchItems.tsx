import type { AgentHarness } from "@repo/contracts";
import { ServerIcon } from "lucide-react";
import { useEffect } from "react";
import { HarnessIcon } from "~/components/sessions/SessionParts";
import { useOpenSettings } from "~/components/settings/settingsNavigation";
import { MenuItem } from "~/components/ui/menu";
import { api } from "~/lib/api";
import { useMachineFocus } from "~/state/machines";
import type { HandoffCli } from "./handoff.logic";

/**
 * Checks the machine again while the menu is open (its ssh login and status), so a session it just became able to open
 * isn't shown as off for minutes. Quiet: the menu still works on what was known.
 */
function CheckMachineOnOpen({ machineId }: { machineId: string }) {
  useEffect(() => {
    void api(`/api/machines/${encodeURIComponent(machineId)}/readiness`, { method: "POST" }).catch(() => {});
  }, [machineId]);
  return null;
}

/**
 * A menu's "New … session" items. One the machine holding the task can't open stays in place, greyed, with why under
 * it; then one item opens that machine's card, where the fix is (docs/features/remote-machines.md#ready-for).
 */
export function SessionLaunchItems({
  clis,
  machine,
  label,
  onPick,
}: {
  clis: readonly HandoffCli[];
  machine: { id: string; name: string } | null;
  label: (harness: AgentHarness) => string;
  onPick: (harness: AgentHarness) => void;
}) {
  const openSettings = useOpenSettings();
  const blocked = clis.some((cli) => cli.unavailable);
  return (
    <>
      {machine ? <CheckMachineOnOpen machineId={machine.id} /> : null}
      {clis.map(({ harness, unavailable }) =>
        unavailable ? (
          <MenuItem key={harness} disabled className="items-start">
            <HarnessIcon harness={harness} className="mt-1" />
            <span className="flex min-w-0 flex-col">
              <span>{label(harness)}</span>
              <span className="text-xs text-muted-foreground">{unavailable}.</span>
            </span>
          </MenuItem>
        ) : (
          <MenuItem key={harness} onClick={() => onPick(harness)}>
            <HarnessIcon harness={harness} />
            {label(harness)}
          </MenuItem>
        ),
      )}
      {blocked && machine ? (
        <MenuItem
          onClick={() => {
            useMachineFocus.getState().focus(machine.id);
            openSettings("integrations.machines.list");
          }}
        >
          <ServerIcon />
          Open {machine.name}'s card
        </MenuItem>
      ) : null}
    </>
  );
}
