import { type Backups, FIRST_RUN_FROM, type HeldNote, type HeldTask, type OldBoardsView } from "@repo/contracts";
import { rowOf, type FoldedGroup } from "../shell/foldedList.logic";

// Bringing boards into Cortex from the old board server's folder or a board file
// (docs/features/board-moves.md#migrating-into-cortex): the pure parts of Settings › Boards. What a terminal needs
// too is in contracts (`moves/boardFiles.ts`).

/**
 * The repositories the boards of a file were backed up to, while Cortex has no backup itself. The result is kept in the
 * browser, so one may have been connected since; until the server says so, it hasn't.
 */
export const backupsLeft = (
  backups: readonly string[],
  now: Pick<Backups, "repository"> | undefined,
): readonly string[] => (now?.repository ? [] : backups);

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** "since 25 Dec", from a day as the server writes it, with the year when it isn't this one. */
function sinceLine(day: string, now: Date, locale?: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return `since ${day}`;
  return `since ${date.toLocaleDateString(locale, { day: "numeric", month: "short", ...(date.getUTCFullYear() === now.getFullYear() ? {} : { year: "numeric" }), timeZone: "UTC" })}`;
}

/** More lines of a kind than this on a board fold away behind their count. */
const NOTES_SHOWN = 3;

/**
 * A board's lines: those shown as they are, and the lists that fold. `dismissing`: Dismiss is on offer, which tells the
 * server every folder's line was read (`DismissOldBoardsInput.shown`), so none of them folds.
 */
export function boardLines(
  { notes, folders }: { notes: readonly string[]; folders: readonly string[] },
  { dismissing }: { dismissing: boolean },
): { shown: string[]; folded: { label: string; lines: readonly string[] }[] } {
  const lists = [
    { label: `${notes.length} notes on its projects and tasks`, lines: notes, folds: notes.length > NOTES_SHOWN },
    {
      label: `${folders.length} project folders to check`,
      lines: folders,
      folds: !dismissing && folders.length > NOTES_SHOWN,
    },
  ];
  return {
    shown: lists.flatMap(({ lines, folds }) => (folds ? [] : lines)),
    folded: lists.filter(({ folds }) => folds).map(({ label, lines }) => ({ label, lines })),
  };
}

export interface HeldList {
  label: string;
  explanation?: string;
  groups: FoldedGroup[];
}

/**
 * The tasks machines held, by machine, then what is said of them in sentences: what the owner asked of one meanwhile,
 * and everything of a result from before the tasks came as data. Nothing where there is none.
 */
export function heldLists(held: readonly HeldNote[], now = new Date(), locale?: string): HeldList[] {
  const tasks = held.filter((note): note is HeldTask => typeof note !== "string");
  const lines = held.filter((note) => typeof note === "string");
  // By prefix, as two machines can have one name.
  const byMachine = new Map<string | null, { name: string; prefix: string | null; theirs: HeldTask[] }>();
  for (const task of tasks) {
    const group = byMachine.get(task.prefix);
    if (group) group.theirs.push(task);
    else {
      const name = task.machine ?? "a machine that was removed";
      byMachine.set(task.prefix, { name, prefix: task.prefix, theirs: [task] });
    }
  }
  const machines = [...byMachine.values()];
  const named = ({ name, prefix }: { name: string; prefix: string | null }) =>
    prefix !== null && machines.filter((other) => other.name === name).length > 1 ? `${name} (${prefix})` : name;
  const lists: HeldList[] = [];
  if (tasks.length > 0) {
    const only = machines.length === 1 ? machines[0]!.name : undefined;
    const one = tasks.length === 1;
    lists.push({
      label: `${plural(tasks.length, "task")} ${one ? "was" : "were"} held by ${only ?? `${machines.length} machines`}`,
      explanation: `${one ? "It comes" : "They come"} as the board last knew ${one ? "it" : "them"}: changes made on ${only ?? "their machine"} after that aren't brought.`,
      groups: machines.map(({ theirs, ...machine }) => ({
        ...(only === undefined ? { heading: `${plural(theirs.length, "task")} on ${named(machine)}` } : {}),
        rows: theirs.map(({ task, title, since }) => ({ number: task, title, detail: sinceLine(since, now, locale) })),
      })),
    });
  }
  if (lines.length > 0) {
    lists.push({
      // Most are something the owner asked for that wasn't carried out.
      label:
        lines.length === 1
          ? "1 note on a held task: it may need doing again here"
          : `${lines.length.toLocaleString()} notes on held tasks: some may need doing again here`,
      groups: [{ rows: lines.map(rowOf) }],
    });
  }
  return lists;
}

export type OldBoardsState = "reading" | "failed" | "refused" | "ready" | "brought";

/**
 * Where the boards from before Cortex stand, or null when there is nothing to do: no old folder here, or no board in it.
 * A failed refresh keeps what was read.
 */
export function oldBoardsState(read: { data: OldBoardsView | undefined; error: Error | null }): OldBoardsState | null {
  if (!read.data) return read.error ? "failed" : "reading";
  if (!read.data.found) return null;
  if (read.data.brought) return "brought";
  const { refusal, boards, unreadable } = read.data.report;
  if (refusal !== null) return "refused";
  return boards.length + unreadable.length > 0 ? "ready" : null;
}

type FoundOldBoards = Extract<OldBoardsView, { found: true }>;

/** The line that offers the old boards. */
export function oldBoardsOffer({ boards, unreadable }: FoundOldBoards["report"]): { title: string; line: string } {
  if (boards.length === 0) {
    const one = unreadable.length === 1;
    return {
      title: `Your old board${one ? "" : "s"} can't be read`,
      line: `${plural(unreadable.length, "board")} from before Cortex ${one ? "is" : "are"} still in the old folder on this computer.`,
    };
  }
  const one = boards.length === 1;
  const tasks = boards.reduce((sum, { counts }) => sum + counts.tasks, 0);
  return {
    title: `Bring in your board${one ? "" : "s"} from before Cortex?`,
    line: `${plural(boards.length, "board")} with ${tasks === 0 ? "no tasks" : plural(tasks, "task")} ${one ? "is" : "are"} still in the old folder on this computer.`,
  };
}

/** The line after they came, with what is left to do by hand. */
export function oldBoardsLeft(
  brought: NonNullable<FoundOldBoards["brought"]>,
  { removed, unreadable }: { removed: boolean; unreadable: number },
): { title: string; line: string } {
  const sum = (of: "held" | "folders") => brought.boards.reduce((n, board) => n + board[of].length, 0);
  const [machines, held, folders] = [brought.machines.length, sum("held"), sum("folders")];
  // They went with the folder: there is nothing left to commit or copy.
  const worktrees = removed ? 0 : brought.worktrees.length;
  const backups = brought.backups.length;
  const left = [
    machines > 0 ? `${plural(machines, "machine")} still ${machines === 1 ? "has" : "have"} to join` : null,
    backups > 0
      ? `the ${backups === 1 ? "backup" : "backups"} to GitHub ${backups === 1 ? "has" : "have"} to be connected again`
      : null,
    // Lines, not tasks: one held task can have another for what was asked of it meanwhile.
    held > 0 ? `there ${held === 1 ? "is" : "are"} ${plural(held, "note")} to read on tasks a machine held` : null,
    folders > 0 ? `${plural(folders, "project folder")} ${folders === 1 ? "isn't" : "aren't"} set` : null,
    unreadable > 0 ? `${plural(unreadable, "board")} couldn't be read` : null,
    worktrees > 0
      ? `${plural(worktrees, "worktree")} ${worktrees === 1 ? "has" : "have"} work that isn't committed or pushed`
      : null,
    removed ? null : "the old folder is still on this computer",
  ].filter((part) => part !== null);
  const said = left.length > 1 ? `${left.slice(0, -1).join(", ")}, and ${left.at(-1)}` : (left[0] ?? "");
  const count = brought.boards.length;
  return {
    title: count === 1 ? "Your old board is here" : `Your ${count} old boards are here`,
    line: said ? `${said[0]!.toUpperCase()}${said.slice(1)}.` : "",
  };
}

/** The line under Download everything naming the boards it leaves out, as they can't be read; null when none. */
export function leftOutLine(boards: readonly { name: string; error: string | null }[]): string | null {
  const names = boards.filter((b) => b.error !== null).map((b) => b.name);
  return names.length === 0 ? null : `Left out, as they can't be read: ${names.join(", ")}.`;
}

/**
 * Settings opened by the desktop's first run (`?from=first-run`, `OLD_BOARDS_FIRST_RUN_PATH`): its Bring them in takes
 * the untouched starter board's place (docs/features/board-moves.md#a-first-runs-bring).
 */
export const openedByFirstRun = (search: object): boolean => (search as { from?: unknown }).from === FIRST_RUN_FROM;

/** What Bring them in sends: nothing but for the first run's, so any other bring works as it always has. */
export const bringBody = (replaceStarter: boolean): { replaceStarter?: true } =>
  replaceStarter ? { replaceStarter: true } : {};
