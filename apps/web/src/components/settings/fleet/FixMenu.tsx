import type { Machine, MachineFixProgress, ReadinessRow } from "@repo/contracts";
import { CheckIcon, ChevronDownIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Group } from "~/components/ui/group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { useDismissMachineFix, useStartMachineFix } from "~/state/fleet";
import { fixFor, fixMenu, fixStatus, type FixChoice, type FixMenuView } from "./fixMenu.logic";

// A check's Fix menu (docs/features/fleet.md#fixing-from-the-board): the best way to fix it as a button, every
// way in the menu beside it with what it does or why not, and while one runs, its progress where the button was.

const copy = (text: string) => {
  navigator.clipboard.writeText(text).then(
    () => toastManager.add({ type: "success", title: "Copied", description: text }),
    () => toastManager.add({ type: "error", title: "Couldn't copy the command", description: text }),
  );
};

function FixButton({
  view,
  onChoose,
  pending,
}: {
  view: FixMenuView;
  onChoose: (choice: FixChoice) => void;
  pending: boolean;
}) {
  const { primary } = view;
  if (!primary) return null;
  const variant = primary.choice === "copy" ? "outline" : "default";
  return (
    <Group aria-label="Fix">
      <Button size="sm" variant={variant} disabled={pending} onClick={() => onChoose(primary.choice)}>
        {primary.label}
      </Button>
      <Menu>
        <MenuTrigger render={<Button size="sm" variant={variant} aria-label="Every way to fix it" />}>
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end" className="w-72">
          {view.items.map((item) => (
            <MenuItem
              key={item.choice}
              disabled={item.disabled}
              onClick={() => onChoose(item.choice)}
              className="flex-col items-start gap-0"
            >
              <span>{item.label}</span>
              {/* A hint is a command or a sentence (Repair's): long commands still break, words don't. */}
              <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{item.hint}</span>
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </Group>
  );
}

/** What a fix that ran says on its row: running with Stop, or how it ended with what it printed. */
function FixResult({ progress, machine }: { progress: MachineFixProgress; machine: Pick<Machine, "id" | "name"> }) {
  const dismiss = useDismissMachineFix();
  const status = fixStatus(progress);
  const stop = () => dismiss.mutate({ machineId: machine.id, fix: progress.fix });
  if (status.tone === "running") {
    return (
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Spinner size="xs" className="shrink-0" />
        <span className="min-w-0">{status.text}</span>
        <Button size="sm" variant="ghost-muted" className="shrink-0" onClick={stop} disabled={dismiss.isPending}>
          Stop
        </Button>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center gap-1">
        <span className={cn("text-xs", status.tone === "done" ? "text-success" : "text-destructive-foreground")}>
          {status.tone === "done" ? <CheckIcon aria-hidden className="me-0.5 inline size-3.5 align-[-2px]" /> : null}
          {status.text}
        </span>
        <Button size="icon-micro" variant="ghost-muted" aria-label="Dismiss" onClick={stop}>
          <XIcon />
        </Button>
      </div>
      {progress.output ? (
        <pre className="max-h-40 max-w-full overflow-auto rounded bg-muted/60 px-2 py-1.5 font-mono text-2xs whitespace-pre-wrap break-words text-muted-foreground">
          {progress.output}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * The Fix part of a row, or null where the board can't fix anything there (the row then shows its command as before).
 * `control` is the button (or the running fix) for the row's right; `result` how a finished one ended, for below it.
 */
export function useFixControls(
  machine: Parameters<typeof fixMenu>[0] & Pick<Machine, "id">,
  row: ReadinessRow,
  fixes: readonly MachineFixProgress[] | undefined,
): { control: ReactNode; result: ReactNode } | null {
  const start = useStartMachineFix();
  if (!fixes) return null;
  const view = fixMenu(machine, row, fixes);
  const progress = fixFor(row, fixes);
  // A row whose check passes has no menu, but keeps what fixed it until that is dismissed.
  if (!view && !progress) return null;
  const running = progress?.state === "running";
  const choose = (choice: FixChoice) => {
    if (choice === "copy") {
      if (row.fix) copy(row.fix.command);
      return;
    }
    start.mutate({ machineId: machine.id, fix: row.fixId!, mode: choice });
  };
  return {
    control: running ? (
      <FixResult progress={progress} machine={machine} />
    ) : view ? (
      <FixButton view={view} onChoose={choose} pending={start.isPending} />
    ) : null,
    result: progress && !running ? <FixResult progress={progress} machine={machine} /> : null,
  };
}
