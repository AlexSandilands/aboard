import type { FleetResponse } from "@repo/contracts";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import type { JoinCode } from "~/state/joinCodes";
import { JoinMachinePart } from "./JoinMachinePart";

/**
 * Add a machine: it joins with a code and opens its connection to the board itself
 * (docs/features/fleet.md#joining-with-a-code). `join` comes from the caller, which makes the code as it opens the window.
 */
export function AddMachineDialog({
  data,
  inCloud,
  join,
  onByHand,
  onClose,
}: {
  data: FleetResponse;
  inCloud: boolean;
  join: JoinCode;
  /** Makes a credential for a script instead of the code. Only the Devices page offers it. */
  onByHand?: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Add a machine</DialogTitle>
          <DialogDescription>
            Run two commands on the computer your agents work on. It connects to this board by itself, and again after a
            restart or a lost network.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          <JoinMachinePart data={data} inCloud={inCloud} join={join} onClose={onClose} />
          {onByHand && !join.status?.machine ? (
            <p className="text-xs text-muted-foreground">
              Setting it up with a script?{" "}
              <button
                type="button"
                className="cursor-pointer rounded-sm text-foreground/80 underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={onByHand}
              >
                Make a credential by hand
              </button>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {join.status?.state === "joined" ? "Close" : "Cancel"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
