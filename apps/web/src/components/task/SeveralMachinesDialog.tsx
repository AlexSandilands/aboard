import type { Machine, MachineList } from "@repo/contracts";
import { useId, useState, type ReactNode } from "react";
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
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { severalChoice, severalRows, severalStart, type RunOnOption } from "./runOn.logic";

// Several machines… in a Runs on menu (docs/features/fleet.md#several-machines): the machines the board picks among as
// a task goes, or the ones it leaves out.

/**
 * For a Run on menu: `open` shows the chooser, `dialog` is it, rendered outside the menu so it outlives it. Cancel keeps
 * the choice as it was.
 */
export function useSeveralMachines(props: Omit<Parameters<typeof SeveralMachines>[0], "onClose">): {
  open: () => void;
  dialog: ReactNode;
} {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return {
    open: () => setOpen(true),
    dialog: open ? (
      <Dialog open onOpenChange={(next) => !next && close()}>
        <DialogPopup className="max-w-md">
          <SeveralMachines {...props} onClose={close} />
        </DialogPopup>
      </Dialog>
    ) : null,
  };
}

const TONE_DOT = { ready: "bg-success", warning: "bg-warning", off: "bg-muted-foreground/50" } as const;

function SeveralMachines({
  options,
  value,
  machines,
  what,
  unsetUp,
  onSave,
  onClose,
}: {
  /** The menu's options: each machine's state for the project comes from them. */
  options: readonly RunOnOption[];
  /** The choice as it is. */
  value: string | null;
  machines: readonly Machine[];
  /** What starts: "a task" for a project or an epic, "#42" for one. */
  what: string;
  /** It can be saved with the project set up on none of them (`severalChoice`). */
  unsetUp?: boolean;
  onSave: (runOn: string) => void;
  onClose: () => void;
}) {
  // As it opened: a change made elsewhere meanwhile doesn't move the ticks.
  const [start] = useState(() => severalStart(value, machines));
  const [mode, setMode] = useState<MachineList["mode"]>(start.mode);
  // Each side keeps its own ticks, so looking at the other one loses nothing.
  const [ticked, setTicked] = useState({ only: new Set(start.only), except: new Set(start.except) });
  const hint = useId();
  const rows = severalRows(options, mode);
  const choice = severalChoice(mode, ticked[mode], rows, unsetUp);
  const toggle = (id: string) =>
    setTicked((was) => {
      const next = new Set(was[mode]);
      if (!next.delete(id)) next.add(id);
      return { ...was, [mode]: next };
    });
  const save = () => {
    onSave(choice.value);
    onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Several machines</DialogTitle>
        <DialogDescription>As {what} starts, the board picks a ready one with room.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-3 space-y-0 text-sm">
        <ToggleGroup
          aria-label="Which machines"
          value={[mode]}
          onValueChange={([next]) => {
            if (next === "only" || next === "except") setMode(next);
          }}
        >
          <Toggle value="only">Only these</Toggle>
          <Toggle value="except">Any except these</Toggle>
        </ToggleGroup>
        <ul
          aria-label={mode === "only" ? "Machines to use" : "Machines to leave out"}
          className="m-0 max-h-80 list-none divide-y divide-border/50 overflow-y-auto rounded-lg border p-0"
        >
          {rows.map((row) => (
            <li key={row.id}>
              <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0 accent-primary"
                  checked={ticked[mode].has(row.id)}
                  onChange={() => toggle(row.id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 font-medium">
                    <span className="truncate">{row.name}</span>
                    <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[row.tone])} />
                  </span>
                  {row.detail ? (
                    <span className="block text-xs wrap-break-word text-muted-foreground">{row.detail}</span>
                  ) : null}
                  {row.note ? <span className="block text-xs text-foreground/75">{row.note}</span> : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
        {start.removed > 0 ? (
          <p className="text-xs text-muted-foreground">
            {start.removed === 1 ? "One machine on this list has" : `${start.removed} machines on this list have`} been
            removed.
          </p>
        ) : null}
        <p id={hint} aria-live="polite" className={cn("text-xs", choice.blocked && "text-muted-foreground")}>
          {choice.line}
        </p>
        {mode === "except" ? (
          <p className="text-xs text-muted-foreground">
            To leave a machine out everywhere, set Takes new work in its settings to Only tasks I pick it for.
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button size="sm" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" disabled={choice.blocked} aria-describedby={hint} onClick={save}>
          Save
        </Button>
      </DialogFooter>
    </>
  );
}
