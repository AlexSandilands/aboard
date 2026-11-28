import type { Machine, MachineProjectView } from "@repo/contracts";
import { T3Code } from "~/components/handoff/providerIcons";
import { useOpenSettings } from "~/components/settings/settingsNavigation";
import { Spinner } from "~/components/ui/spinner";
import { useAddMachineProjectToT3, useMachineFocus, useMachineProjectT3 } from "~/state/machines";
import { CHECKOUT_T3_ACTIONS, checkoutT3Line } from "./machines.logic";

/**
 * Under a set-up checkout: whether the machine's own T3 Code has it as a project, with Add, Add again or Connect…
 * (docs/features/remote-machines.md#its-project-in-t3-code). Nothing for a checkout that isn't set up.
 */
export function CheckoutT3Line({ machine, view }: { machine: Machine; view: MachineProjectView }) {
  const connected = machine.connection === "connected";
  const settled = view.state === "ready" && view.clone?.state !== "running";
  const t3 = useMachineProjectT3(machine.id, view.projectId, {
    enabled: connected && settled,
    t3State: machine.t3?.state ?? null,
    folder: view.path,
  });
  const add = useAddMachineProjectToT3();
  const openSettings = useOpenSettings();
  if (!connected) return null;
  const line = checkoutT3Line(view, t3.data, machine.name, add.isPending);
  if (!line) return null;
  const act = () => {
    if (line.action === "connect") {
      // The card's T3 Code part, brought into view: on the Machines page this is, from a project's settings too.
      useMachineFocus.getState().focus(machine.id);
      openSettings("integrations.machines.list");
    } else if (line.action) {
      add.mutate({ machineId: machine.id, projectId: view.projectId });
    }
  };
  return (
    // The icon keeps to the first line and the text wraps beside it, with the action at its end, on a phone too.
    <span className="flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground">
      <T3Code className="mt-px size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {line.text}
        {line.pending ? <Spinner className="ms-1.5 inline-block size-3 align-[-2px]" /> : null}
        {line.action ? (
          <button
            type="button"
            className="ms-1.5 rounded-sm text-foreground underline underline-offset-2 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            onClick={act}
          >
            {CHECKOUT_T3_ACTIONS[line.action]}
          </button>
        ) : null}
      </span>
    </span>
  );
}
