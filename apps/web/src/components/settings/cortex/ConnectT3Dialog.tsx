import type { Machine } from "@repo/contracts";
import { useId, useState } from "react";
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
import { Input } from "~/components/ui/input";
import { useConnectMachineT3 } from "~/state/fleet";
import { asSentence, t3Line } from "../fleet/fleet.logic";
import { Callout } from "../fleet/parts";

/**
 * Where a machine's pairing link comes from. T3 Code often runs there only because the desktop app started it over
 * SSH, so the steps start from the app, not from T3 Code installed on the machine.
 */
export function PairingHelp({ name }: { name: string }) {
  return (
    <div className="space-y-2 text-xs text-muted-foreground">
      <ol className="list-decimal space-y-1 ps-4 text-foreground/90">
        <li>In the T3 Code desktop app, switch to {name}’s environment (an SSH-connected one counts).</li>
        <li>There, open Settings → Connections and create a link that allows “Operate tasks”.</li>
        <li>Paste it here and press Connect.</li>
      </ol>
      <p>
        Or, on {name}, run <code className="font-mono whitespace-nowrap">t3 auth pairing create --ttl 10m</code> and
        paste the token it prints.
      </p>
      <p>
        A T3 server the desktop app started over SSH stops when the app disconnects. To keep one running, run{" "}
        <code className="font-mono whitespace-nowrap">t3 service install</code> (or{" "}
        <code className="font-mono whitespace-nowrap">t3 up</code>) on {name}.
      </p>
    </div>
  );
}

/** Connects the machine's own T3 Code, where threads of the tasks it holds start, with a link made there. */
export function ConnectT3Dialog({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const connect = useConnectMachineT3();
  const [value, setValue] = useState("");
  const [warning, setWarning] = useState<string | null>(null);
  const inputId = useId();
  const line = t3Line(machine);
  const submit = () => {
    const link = value.trim();
    if (!link || connect.isPending) return;
    setWarning(null);
    connect.mutate(
      { id: machine.id, value: link },
      {
        // The link is single use: it is cleared whether or not it worked.
        onSettled: () => setValue(""),
        onSuccess: (result) => (result.warning ? setWarning(result.warning) : onClose()),
      },
    );
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !connect.isPending && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Connect T3 Code on {machine.name}</DialogTitle>
          <DialogDescription>{line.text}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          {line.connect ? (
            <>
              <PairingHelp name={machine.name} />
              <div className="flex flex-col gap-1">
                <label htmlFor={inputId} className="text-xs font-medium text-foreground/80">
                  Pairing link or token
                </label>
                <Input
                  id={inputId}
                  size="sm"
                  type="password"
                  spellCheck={false}
                  autoComplete="off"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && submit()}
                />
              </div>
            </>
          ) : null}
          {connect.error ? (
            <Callout tone="error">
              <p className="break-words">{asSentence(connect.error.message)}</p>
            </Callout>
          ) : warning ? (
            <Callout tone="warning">
              <p className="break-words">{asSentence(warning)}</p>
            </Callout>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={connect.isPending} onClick={onClose}>
            {line.connect && !warning ? "Cancel" : "Close"}
          </Button>
          {line.connect ? (
            <Button disabled={!value.trim() || connect.isPending} onClick={submit}>
              {connect.isPending ? "Connecting…" : "Connect"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
