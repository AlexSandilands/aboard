import type { ProjectMoveRefusal } from "@repo/contracts";
import { FoldedList } from "~/components/settings/shell/FoldedList";
import { itemsLabel, rowOf } from "~/components/settings/shell/foldedList.logic";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { BoardDot } from "./BoardDot";
import type { MoveNote } from "./movePreview.logic";

/*
 * What the two moves to another board say alike: a project's (MoveProjectDialog) and single tasks' (MoveTasksDialog).
 */

export interface BoardChoice {
  value: string;
  label: string;
  /** Null for one that isn't a board yet. */
  color: number | null;
}

export function BoardSelect({
  items,
  value,
  disabled,
  onPick,
}: {
  items: readonly BoardChoice[];
  value: string;
  disabled: boolean;
  onPick: (value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-foreground/80">Board</span>
      <Select items={items} value={value} onValueChange={(next) => next && onPick(next)} disabled={disabled}>
        <SelectTrigger size="sm" aria-label="Board">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              <span className="flex items-center gap-2">
                {item.color === null ? null : <BoardDot color={item.color} />}
                {item.label}
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

/** The preview couldn't be read. */
export function PreviewFailed({ error, busy, onRetry }: { error: string; busy: boolean; onRetry: () => void }) {
  return (
    <Alert variant="error">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0">{error}</span>
        <Button size="sm" variant="outline" disabled={busy} onClick={onRetry}>
          Try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}

export function PreviewLoading() {
  return (
    <p className="flex items-center gap-2 text-xs text-muted-foreground">
      <Spinner className="size-3.5" /> Working out what moves…
    </p>
  );
}

/** What stands in the way, each with the tasks or machines it is about. */
export function MoveRefusals({ refusals }: { refusals: readonly ProjectMoveRefusal[] }) {
  return refusals.map((refusal) => (
    <Alert key={`${refusal.kind}:${refusal.message}`} variant="warning">
      <AlertTitle>{refusal.message}</AlertTitle>
      {refusal.items.length > 0 ? (
        <AlertDescription>
          <FoldedList
            label={itemsLabel(refusal.items.length)}
            about={refusal.message}
            groups={[{ rows: refusal.items.map(rowOf) }]}
            defaultOpen
          />
        </AlertDescription>
      ) : null}
    </Alert>
  ));
}

/** What else the move does, a line each. */
export function MoveNotes({ notes }: { notes: readonly MoveNote[] }) {
  if (notes.length === 0) return null;
  return (
    <ul className="flex flex-col gap-2 text-xs">
      {notes.map((note) => (
        <li key={note.title}>
          {note.rows.length > 0 ? (
            <FoldedList label={note.title} groups={[{ rows: note.rows }]} />
          ) : (
            // In line with the ones that open.
            <span className="block ps-4.5">{note.title}</span>
          )}
        </li>
      ))}
    </ul>
  );
}
