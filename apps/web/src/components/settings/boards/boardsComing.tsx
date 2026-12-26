import {
  migrationProjectLine,
  oldWorktreeWork,
  type BroughtBoards,
  type HeldNote,
  type MigrationProject,
} from "@repo/contracts";
import type { ReactNode } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import { useSailStatus } from "~/state/queries";
import { Callout } from "../fleet/parts";
import { CommandSnippet, SettingsLink } from "../shell/settingsLayout";
import { FoldedList } from "../shell/FoldedList";
import { rowOf } from "../shell/foldedList.logic";
import { heldLists, holdsLine } from "./boardFiles.logic";

// What the windows that bring boards in have in common: the old folder's and a board file's.

/** More lines of a kind than this on a board fold away behind their count. */
const NOTES_SHOWN = 3;
const NONE: readonly never[] = [];

/** A board that comes, or came, with what to know of it. */
export function ComingBoard({
  name,
  color,
  archived,
  line,
  notes = NONE,
  folders = NONE,
  held = NONE,
  action,
}: {
  name: string;
  color?: number | undefined;
  archived: boolean;
  line: string;
  notes?: readonly string[];
  /** Project folders that weren't set, each with what to do. */
  folders?: readonly string[];
  /** Tasks machines held. */
  held?: readonly HeldNote[];
  action?: ReactNode;
}) {
  const lists = [
    { lines: notes, label: `${notes.length} notes on its projects and tasks` },
    { lines: folders, label: `${folders.length} project folders to check` },
  ];
  const shown = lists.flatMap(({ lines }) => (lines.length > NOTES_SHOWN ? [] : lines));
  return (
    <li className="flex flex-col gap-1.5 px-3 py-2.5">
      <div className="flex items-start gap-3">
        {color === undefined ? null : <BoardDot color={color} className="mt-1 size-3" />}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium break-words">{name}</p>
          <p className="text-xs text-muted-foreground tabular-nums">{archived ? `${line} · Archived` : line}</p>
          {shown.length > 0 ? (
            <ul className="mt-1 flex flex-col gap-1 text-xs text-foreground/80">
              {shown.map((note, i) => (
                // oxlint-disable-next-line react/no-array-index-key -- two projects can have the same line
                <li key={i} className="wrap-anywhere">
                  {note}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        {action}
      </div>
      {/* The window's whole width: beside the dot and the link, a row has no room for its title. */}
      {lists.map(({ lines, label }) =>
        lines.length > NOTES_SHOWN ? (
          <FoldedList key={label} label={label} groups={[{ rows: lines.map(rowOf) }]} />
        ) : null,
      )}
      {heldLists(held).map((list) => (
        <FoldedList key={list.label} {...list} />
      ))}
    </li>
  );
}

export const ComingBoards = ({ label, children }: { label: string; children: ReactNode }) => (
  <ul aria-label={label} className="flex flex-col divide-y divide-border/50 rounded-lg border">
    {children}
  </ul>
);

/** The projects that become one, as they have the same repository; the others come as they are. */
export const combinedLines = (projects: readonly MigrationProject[]): string[] =>
  projects.filter(({ fate }) => fate === "combined").map(migrationProjectLine);

/** Said before boards are brought in, where it changes anything. */
export const SailWillPause = () => (
  <p className="text-xs text-muted-foreground">
    Sail is paused on every board until you resume it, so nothing starts by itself.
  </p>
);

/** Boards that are here now, each with what it left to do, and what they left together. */
export function BroughtList({
  brought: { boards, machines, worktrees, backups },
  colors,
  opens = true,
}: {
  brought: BroughtBoards;
  colors: ReadonlyMap<string, number>;
  /** Whether each links to its board, which loads another page: not where this list would be lost by it. */
  opens?: boolean;
}) {
  const paused = useSailStatus()?.paused === true;
  return (
    <>
      <ComingBoards label="Boards that came">
        {boards.map((board) => (
          <ComingBoard
            key={board.id}
            name={board.name}
            color={colors.get(board.id)}
            archived={board.archived}
            line={holdsLine(board.counts)}
            notes={combinedLines(board.projects)}
            folders={board.folders}
            held={board.held}
            action={
              // Deleted here since, it has no page to open.
              opens && colors.has(board.id) ? (
                <a
                  className="shrink-0 rounded-sm text-xs underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href={board.path}
                  aria-label={`Open ${board.name}`}
                >
                  Open
                </a>
              ) : null
            }
          />
        ))}
      </ComingBoards>
      {paused ? (
        <p className="text-xs text-muted-foreground">
          Sail is paused on every board. Resume it in <SettingsLink to="automations">Automations</SettingsLink> once you
          have looked these over.
        </p>
      ) : null}
      {machines.length > 0 ? (
        <div className="flex flex-col gap-2">
          <div>
            <p className="font-medium">Machines to join again</p>
            <p className="text-xs text-muted-foreground">
              Run this on each, with a code from <SettingsLink to="server.fleet">Add machine</SettingsLink>.
            </p>
          </div>
          {machines.map((machine) => (
            <div key={machine.name} className="flex min-w-0 flex-col gap-1">
              <span className="text-xs break-words">{machine.name}</span>
              <CommandSnippet command={machine.command} />
            </div>
          ))}
        </div>
      ) : null}
      {backups.length > 0 ? (
        <div>
          <p className="font-medium">Backup to connect again</p>
          <p className="text-xs wrap-anywhere text-muted-foreground">
            They were backed up to {backups.join(" and ")} on GitHub. That has stopped: connect a repository in{" "}
            <SettingsLink to="backups">Backups</SettingsLink>.
          </p>
        </div>
      ) : null}
      {worktrees.length > 0 ? (
        <Callout tone="warning">
          <p>
            {worktrees.length === 1 ? "A worktree has" : `${worktrees.length} worktrees have`} work nobody committed or
            pushed. Commit and push it, or copy it, before the old folder is removed.
          </p>
          <FoldedList
            label={worktrees.length === 1 ? "1 worktree" : `${worktrees.length} worktrees`}
            groups={[{ rows: worktrees.map((tree) => ({ title: tree.path, detail: oldWorktreeWork(tree) })) }]}
          />
        </Callout>
      ) : null}
    </>
  );
}

/** Boards that couldn't be read, each with why. */
export const UnreadableBoards = ({ lines }: { lines: readonly string[] }) =>
  lines.length > 0 ? (
    <Callout tone="warning">
      <p>Couldn&apos;t be read, so not brought in:</p>
      <ul className="flex flex-col gap-1 text-xs">
        {lines.map((line) => (
          <li key={line} className="wrap-anywhere">
            {line}
          </li>
        ))}
      </ul>
    </Callout>
  ) : null;
