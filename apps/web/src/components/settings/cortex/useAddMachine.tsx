import { useState } from "react";
import { useFleet } from "~/state/fleet";
import { useJoinCode } from "~/state/joinCodes";
import { AddCredentialDialog } from "../devices/AddCredentialDialog";
import { AddMachineDialog } from "../fleet/AddMachineDialog";

/** The window that adds a machine, with the function that opens it. */
export function useAddMachine() {
  const join = useJoinCode();
  // `by-hand`: a credential for a script, made instead of a code.
  const [open, setOpen] = useState<"code" | "by-hand" | null>(null);
  const data = useFleet(open === "code").data;
  const close = (next: "by-hand" | null) => {
    setOpen(next);
    join.close();
  };
  return {
    add: () => {
      setOpen("code");
      // The code is there at once.
      join.make();
    },
    dialog:
      open === "code" && data ? (
        <AddMachineDialog data={data} join={join} onByHand={() => close("by-hand")} onClose={() => close(null)} />
      ) : open === "by-hand" ? (
        <AddCredentialDialog kind="runner" onClose={() => setOpen(null)} />
      ) : null,
  };
}
