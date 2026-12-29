import { TASK_STATUSES } from "@repo/contracts";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  EllipsisIcon,
  MoveRightIcon,
  StarIcon,
  TagIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, type ComponentProps, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useBoard } from "~/state/queries";
import { useBoardPick } from "~/state/ui";
import { BulkLabelItems, BulkMenuItems, BulkMoveItems } from "./BulkMenuItems";
import { useBulkActions } from "./bulkActions";
import { bulkArchive, bulkMove, bulkPriority } from "./bulkMenu.logic";
import { usePickedTasks } from "./usePickedTasks";

/**
 * The board or the list with the bar for the picked tasks over its bottom. While something is picked it is marked
 * `data-picking`, which rows and sections style themselves by (`group-data-picking/area:`), so starting to pick redraws
 * none of them. `children` come from the parent, so this drawing again leaves them alone.
 */
export function PickArea({ children }: { children: ReactNode }) {
  const picking = useBoardPick((s) => s.picked.length > 0);
  return (
    <div data-picking={picking || undefined} className="group/area relative flex min-h-0 min-w-0 flex-1 flex-col">
      {children}
      {picking ? <PickBar /> : null}
    </div>
  );
}

/** What to do with the picked tasks: the most used of the card menu's bulk actions, and that whole menu under More. */
function PickBar() {
  const actions = useBulkActions();
  const readOnly = useReadOnly();
  const loaded = useBoard().data !== undefined;
  const tasks = usePickedTasks();
  const gone = loaded && tasks.length === 0;
  // Deleted, moved away or archived meanwhile, by the user or by an agent: there is nothing left to pick from.
  useEffect(() => {
    if (gone) useBoardPick.getState().clearPicked();
  }, [gone]);
  if (tasks.length === 0) return null;

  const mark = bulkPriority(tasks, true);
  const unmark = bulkPriority(tasks, false);
  const archive = bulkArchive(tasks, true);
  // Open while it only has refusals to show too: it says which tasks have no plan.
  const canMove = TASK_STATUSES.some(({ value }) => {
    const { move, refused } = bulkMove(tasks, value);
    return move.length + refused.length > 0;
  });
  return (
    // As wide as the area, to measure it: the bar's words give way to its icons where they don't fit.
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-30 flex justify-center px-2 pb-[calc(env(safe-area-inset-bottom)+--spacing(4))] @container/bar">
      <div
        role="toolbar"
        aria-label="Picked tasks"
        className="dropdown-glass pointer-events-auto flex max-w-full items-center justify-center gap-0.5 @max-[130px]/bar:flex-wrap rounded-xl p-1.5 ps-3 whitespace-nowrap shadow-[0_10px_30px_-8px_rgb(0_0_0/35%)] select-none motion-safe:animate-pick-bar"
      >
        <span role="status" className="pe-2 text-sm font-semibold tabular-nums">
          {tasks.length}
          <span className="@max-[480px]/bar:sr-only"> selected</span>
        </span>
        <BarMenu
          icon={MoveRightIcon}
          label="Move to"
          wordy
          hiding="@max-[170px]/bar:hidden"
          disabled={readOnly || !canMove}
        >
          <BulkMoveItems tasks={tasks} />
        </BarMenu>
        <BarMenu icon={TagIcon} label="Labels" hiding="@max-[210px]/bar:hidden" disabled={readOnly}>
          <BulkLabelItems tasks={tasks} />
        </BarMenu>
        <BarButton
          icon={StarIcon}
          label={mark.length || !unmark.length ? "Mark as priority" : "Remove priority"}
          word="Priority"
          hiding="@max-[350px]/bar:hidden"
          filled={mark.length === 0 && unmark.length > 0}
          disabled={readOnly || (!mark.length && !unmark.length)}
          onClick={() => void (mark.length ? actions.setPriority(mark, true) : actions.setPriority(unmark, false))}
        />
        {archive.length ? (
          <BarButton
            icon={ArchiveIcon}
            label="Archive"
            hiding="@max-[350px]/bar:hidden"
            disabled={readOnly}
            onClick={() => void actions.archive(archive, true)}
          />
        ) : (
          <BarButton
            icon={ArchiveRestoreIcon}
            label="Unarchive"
            hiding="@max-[350px]/bar:hidden"
            disabled={readOnly}
            onClick={() => void actions.archive(tasks, false)}
          />
        )}
        <BarMenu icon={EllipsisIcon} label="More" disabled={readOnly}>
          <BulkMenuItems tasks={tasks} />
        </BarMenu>
        <span aria-hidden className="mx-1 h-4.5 w-px bg-border @max-[210px]/bar:hidden" />
        <BarButton icon={XIcon} label="Clear" onClick={() => useBoardPick.getState().clearPicked()} />
      </div>
    </div>
  );
}

interface BarItem {
  icon: LucideIcon;
  label: string;
  /** The word on the button, when its name says more. */
  word?: string;
  /** Keeps its word where the others are down to their icons. */
  wordy?: boolean;
  /** Where the bar has too little room for it, it is left out: under More it is still at hand. */
  hiding?: string;
  filled?: boolean;
}

function BarButton({
  icon: Icon,
  label,
  word,
  wordy,
  hiding,
  filled,
  ...props
}: BarItem & ComponentProps<typeof Button>) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={label}
      title={label}
      {...props}
      className={cn("px-2 max-md:h-11 max-md:min-w-11", hiding)}
    >
      <Icon className={cn(filled && "fill-current text-warning")} />
      <span className={wordy ? "@max-[480px]/bar:hidden" : "@max-[640px]/bar:hidden"}>{word ?? label}</span>
    </Button>
  );
}

function BarMenu({ children, disabled, ...item }: BarItem & { disabled?: boolean; children: ReactNode }) {
  return (
    <Menu>
      <MenuTrigger disabled={disabled} render={<BarButton {...item} />} />
      <MenuPopup side="top" align="center" sideOffset={10}>
        {children}
      </MenuPopup>
    </Menu>
  );
}
