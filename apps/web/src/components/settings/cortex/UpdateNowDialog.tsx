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
import { useOffline } from "~/state/connection";
import { useStartCortexUpdate } from "~/state/cortexUpdate";
import { asSentence } from "../fleet/fleet.logic";
import { Callout } from "../fleet/parts";

/**
 * What Update now does, before it does it (ADRs 0057, 0060); and why it can't, when it can't. `hosted`: Cortex has no computer
 * of the owner's, so all agents are on other machines and go on.
 */
export function UpdateNowDialog({
  from,
  to,
  hosted,
  onClose,
}: {
  from: string;
  to: string;
  hosted: boolean;
  onClose: () => void;
}) {
  const start = useStartCortexUpdate();
  const offline = useOffline();
  return (
    <Dialog open onOpenChange={(next) => !next && !start.isPending && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Update Cortex to v{to}?</DialogTitle>
          <DialogDescription>It now runs v{from}. This is what happens:</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          <ol className="list-decimal space-y-2 ps-4 marker:text-muted-foreground">
            <li>
              {hosted
                ? "Cortex downloads the new version and waits until it has finished what it does itself, such as merging a pull request. You can cancel until then."
                : "Cortex downloads the new version and waits for the runs on its computer to end. No new ones start there meanwhile. You can cancel until then."}
            </li>
            <li>
              {hosted
                ? "It copies all boards and restarts. They are away for about a minute. Runs on your machines go on."
                : "It copies all boards and restarts. They are away for about a minute, for your other machines too."}
            </li>
            <li>
              If v{to} doesn’t start, or a board doesn’t open in it, v{from} and the copy come back by themselves.
            </li>
          </ol>
          <p className="text-xs text-muted-foreground">
            {hosted
              ? "Agents can’t reach the board while it restarts. "
              : "T3 Code threads and terminal sessions aren’t waited for. They go on, but can’t reach the board while it restarts. "}
            Connected machines update by themselves afterwards.
          </p>
          {start.error ? (
            <Callout tone="error">
              <p className="break-words">{asSentence(start.error.message)}</p>
            </Callout>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={start.isPending} onClick={onClose}>
            Not now
          </Button>
          <Button disabled={start.isPending || offline} onClick={() => start.mutate(to, { onSuccess: onClose })}>
            {start.isPending ? "Starting…" : "Update now"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
