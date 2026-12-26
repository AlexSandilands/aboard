import type { CustomAutomation } from "@repo/contracts";
import { useMemo, useState } from "react";
import { MachinePicker } from "~/components/machines/MachinePicker";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { toastManager } from "~/components/ui/toast";
import { downloadText } from "~/lib/download";
import { useExportCustomAutomation } from "~/state/customAutomations";
import { useSkillLibrary, useSkillSync } from "~/state/skills";
import { bundleFilename } from "./customAutomationImport.logic";
import { skillReaders, skillToRead } from "./exportSkill.logic";

/**
 * Export: downloads the automation's file, with the skill its agent names. A skill the board doesn't hold is read from
 * a machine the user picks, or left out.
 */
export function ExportAutomationButton({ custom }: { custom: CustomAutomation }) {
  const exporting = useExportCustomAutomation();
  const library = useSkillLibrary().data;
  const missing = skillToRead(custom, library);
  const syncs = useSkillSync(missing !== null).data;
  const readers = useMemo(() => (missing ? skillReaders(syncs, missing) : undefined), [syncs, missing]);
  const [asking, setAsking] = useState(false);
  const [machineId, setMachineId] = useState<string | null>(null);

  const run = (from: string | null) =>
    exporting.mutate(
      { id: custom.id, machineId: from },
      {
        onSuccess: (bundle) => {
          setAsking(false);
          downloadText(bundleFilename(custom.name), `${JSON.stringify(bundle, null, 2)}\n`);
          if (bundle.skill) {
            toastManager.add({
              type: "info",
              title: `The skill ${bundle.skill.name} is in the file`,
              description: "Only its SKILL.md travels, not other files beside it. Check it for anything private.",
            });
          }
        },
      },
    );

  return (
    <>
      <Button
        size="xs"
        variant="ghost-muted"
        busy={exporting.isPending}
        onClick={() => (missing ? setAsking(true) : run(null))}
      >
        Export
      </Button>
      <Dialog open={asking} onOpenChange={setAsking}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>Read the skill from a machine?</DialogTitle>
            <DialogDescription>
              Its agent uses the skill {missing}, which isn&apos;t one of the board&apos;s skills. Pick a machine that
              has it to put it in the file, or export without it.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <MachinePicker value={machineId} onChange={setMachineId} unavailable={readers} label="Read it from" />
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
            <Button
              variant="outline"
              busy={exporting.isPending && exporting.variables.machineId === null}
              disabled={exporting.isPending}
              onClick={() => run(null)}
            >
              Export without it
            </Button>
            <Button
              busy={exporting.isPending && exporting.variables.machineId !== null}
              disabled={!machineId || exporting.isPending}
              onClick={() => run(machineId)}
            >
              Export with it
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
