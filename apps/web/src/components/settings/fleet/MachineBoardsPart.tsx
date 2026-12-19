import { SAIL_LIMIT_KEYS, type Machine, type SailLimits, type SailLimitsOverride } from "@repo/contracts";
import { useState, type ReactNode } from "react";
import {
  LIMIT_LABELS,
  boardCell,
  boardRowNote,
  editMachineLimit,
  editOverride,
  limitText,
  type LimitKey,
} from "~/components/boards/machineBoards.logic";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { useSetMachineBoard } from "~/state/fleet";
import { useSailMachines, useUpdateMachineLimits } from "~/state/sailFleet";
import { useBoards } from "~/state/boards";
import { resetLimitsLabel } from "./fleet.logic";
import { Part } from "./parts";

// The boards of the server a machine works for, on its card (ADR 0038, mockup layout 2): the machine's limits in the
// first row, shared by every board, then a row for each board with its switch and the limits it sets for itself. An
// empty cell follows the machine, whose value shows in it in gray.

const refuse = (problem: string) => toastManager.add({ type: "warning", title: "Not saved", description: problem });

/** A cell that saves when the user leaves it or presses Enter; Escape puts back what it was. */
function LimitCell({
  value,
  placeholder,
  label,
  wide,
  own,
  disabled,
  onSave,
}: {
  value: string;
  placeholder: string;
  label: string;
  wide: boolean;
  /** A board's own value, which stands out from one that follows the machine. */
  own: boolean;
  disabled: boolean;
  /** Saves the text, or calls `undo` when it is refused here or by the server, so the cell shows what is saved. */
  onSave: (text: string, undo: () => void) => void;
}) {
  const [text, setText] = useState(value);
  const [shown, setShown] = useState(value);
  // What the server says now wins over an edit that was saved or refused.
  if (shown !== value) {
    setShown(value);
    setText(value);
  }
  return (
    <Input
      size="sm"
      aria-label={label}
      autoComplete="off"
      inputMode={wide ? "text" : "decimal"}
      disabled={disabled}
      className={cn(wide ? "w-32" : "w-20", own && "border-primary/60")}
      value={text}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text.trim() !== value && onSave(text, () => setText(value))}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          e.stopPropagation();
          setText(value);
        }
      }}
    />
  );
}

/** A table row; on a narrow window each becomes a small block, its cells labelled. */
const rowClass = "border-t border-border/50 max-sm:grid max-sm:grid-cols-2 max-sm:gap-x-3 max-sm:py-1.5";
const cellClass =
  "px-2 py-1.5 align-middle max-sm:py-1 max-sm:before:block max-sm:before:text-2xs max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]";

function MachineRow({ machine, totals }: { machine: Machine; totals: SailLimits }) {
  const save = useUpdateMachineLimits(machine.id);
  return (
    <tr className={rowClass}>
      <td className="px-2 py-1.5 max-sm:col-span-2">
        <span className="text-sm font-medium">{machine.boards ? "Every board" : machine.name}</span>
      </td>
      {SAIL_LIMIT_KEYS.map((key) => (
        <td key={key} data-label={LIMIT_LABELS[key]} className={cellClass}>
          <LimitCell
            value={limitText(totals, key)}
            placeholder={key === "quietHours" ? "None" : "No cap"}
            label={`${LIMIT_LABELS[key]} on ${machine.name}`}
            wide={key === "quietHours"}
            own={false}
            disabled={save.isPending}
            onSave={(text, undo) => {
              const edit = editMachineLimit(key, text);
              if ("problem" in edit) {
                refuse(edit.problem);
                undo();
              } else save.mutate(edit.input, { onError: undo });
            }}
          />
        </td>
      ))}
    </tr>
  );
}

function BoardRow({
  machine,
  board,
  totals,
  cells,
}: {
  machine: Machine;
  board: { id: string; name: string; on: boolean; limits: SailLimitsOverride | null };
  totals: SailLimits | null;
  /** Whether its own limits show: they are one click deeper, behind "Limits per board". */
  cells: boolean;
}) {
  const set = useSetMachineBoard();
  const saveCell = (key: LimitKey, text: string, undo: () => void) => {
    const edit = editOverride(board.limits, totals, key, text);
    if ("problem" in edit) {
      refuse(edit.problem);
      undo();
    } else set.mutate({ id: machine.id, boardId: board.id, limits: edit.limits }, { onError: undo });
  };
  return (
    <tr className={cn(rowClass, !board.on && "text-muted-foreground")}>
      <td className="px-2 py-1.5 max-sm:col-span-2" colSpan={cells ? undefined : SAIL_LIMIT_KEYS.length + 1}>
        <span className="flex items-center gap-2.5">
          <Switch
            size="sm"
            aria-label={`${machine.name} works for ${board.name}`}
            checked={board.on}
            disabled={set.isPending}
            onCheckedChange={(on) => set.mutate({ id: machine.id, boardId: board.id, on })}
          />
          <span className="min-w-0">
            <span className="block max-w-56 truncate text-sm font-medium" title={board.name}>
              {board.name}
            </span>
            {cells ? (
              // Wraps rather than widening the column, so switching a board off doesn't squeeze the cells.
              <span className="block text-xs text-muted-foreground sm:max-w-56">
                {boardRowNote(board.on, board.limits)}
              </span>
            ) : null}
          </span>
        </span>
      </td>
      {(cells ? SAIL_LIMIT_KEYS : []).map((key) => {
        const cell = boardCell(board.limits, totals, key);
        return (
          <td key={key} data-label={LIMIT_LABELS[key]} className={cellClass}>
            <LimitCell
              value={cell.value}
              placeholder={cell.placeholder}
              label={`${LIMIT_LABELS[key]} for ${board.name} on ${machine.name}`}
              wide={key === "quietHours"}
              own={!cell.follows}
              disabled={set.isPending || !board.on}
              onSave={(text, undo) => saveCell(key, text, undo)}
            />
          </td>
        );
      })}
    </tr>
  );
}

/**
 * The machine's limits, the one place they are edited (Sail's page keeps the board's), and with several boards which
 * ones it works for and what each asks of it for itself, one click deeper.
 */
export function MachineBoardsPart({ machine }: { machine: Machine }) {
  const sail = useSailMachines().data?.find((m) => m.id === machine.id);
  const totals = sail?.limits ?? null;
  const reset = useUpdateMachineLimits(machine.id);
  const [perBoard, setPerBoard] = useState(false);
  const boards = useBoards().data;
  // Under the machine's values, not in the heading: it is about them, and a phone has no room beside the title.
  const own = sail?.ownLimits ? (
    <div className="min-w-0">
      {/* Wraps, within the card, where the default board's name is long. */}
      <Button
        size="sm-multiline"
        variant="outline"
        className="h-auto max-w-full text-start break-words"
        disabled={reset.isPending}
        onClick={() => reset.mutate({ reset: true })}
      >
        {resetLimitsLabel(boards, machine.boards !== null)}
      </Button>
    </div>
  ) : null;
  if (!machine.boards) {
    return totals ? (
      <Part title="Limits">
        <LimitsTable machine={machine} totals={totals} />
        {own}
      </Part>
    ) : null;
  }
  const on = machine.boards.filter((board) => board.on).length;
  return (
    <Part
      title={`Works for ${on} of ${machine.boards.length} boards`}
      infoLabel="How a board's limits work"
      info={
        <>
          Switched off, {machine.name} takes nothing new from the board and finishes what it has. An empty cell follows
          the machine, and a board&apos;s own number can&apos;t go above it. A board&apos;s quiet hours replace the
          machine&apos;s.
        </>
      }
      action={
        <Button size="sm" variant="ghost" aria-expanded={perBoard} onClick={() => setPerBoard(!perBoard)}>
          {perBoard ? "Hide per board" : "Limits per board"}
        </Button>
      }
    >
      <LimitsTable machine={machine} totals={totals}>
        {machine.boards.map((board) => (
          <BoardRow key={board.id} machine={machine} board={board} totals={totals} cells={perBoard} />
        ))}
      </LimitsTable>
      {own}
    </Part>
  );
}

function LimitsTable({
  machine,
  totals,
  children,
}: {
  machine: Machine;
  totals: SailLimits | null;
  children?: ReactNode;
}) {
  return (
    <div className="-mx-2 overflow-x-auto">
      <table className="w-full border-collapse text-start text-sm">
        <thead className="max-sm:hidden">
          <tr>
            <th className="px-2 py-1 text-start text-xs font-medium text-muted-foreground">
              {machine.boards ? "Board" : "Machine"}
            </th>
            {SAIL_LIMIT_KEYS.map((key) => (
              <th key={key} className="px-2 py-1 text-start text-xs font-medium text-muted-foreground">
                {LIMIT_LABELS[key]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {totals ? <MachineRow machine={machine} totals={totals} /> : null}
          {children}
        </tbody>
      </table>
    </div>
  );
}
