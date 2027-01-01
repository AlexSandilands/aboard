import { boardBasePath, type BoardList, type ListedBoard } from "@repo/contracts";
import { ChevronRightIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import { boardActions, boardFacts, boardGroups, mainAction } from "~/components/boards/boards.logic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { MenuItem, MenuSeparator } from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { useCopy } from "~/hooks/useCopy";
import { useNow } from "~/hooks/useNow";
import { cn } from "~/lib/utils";
import { exportHref } from "~/state/boardFiles";
import { useBoards, useRestoreBoard } from "~/state/boards";
import { ListRow, ListRows } from "../shell/listRows";
import { SettingsNote, SettingsSection } from "../shell/settingsLayout";
import { AddFromFile } from "./AddFromFile";
import { EditBoardDialog, NewBoardDialog } from "./BoardNameDialog";
import { ArchiveBoardWindow, DeleteBoardWindow, TurnBackOnWindow } from "./BoardWindows";
import { OldBoards } from "./OldBoards";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

type Ask = "edit" | "archive" | "delete" | "turn-on";

function BoardRow({ board, list, onAsk }: { board: ListedBoard; list: BoardList; onAsk: (what: Ask) => void }) {
  const restore = useRestoreBoard();
  const { copy: copyFolder } = useCopy("folder's path");
  const { copy: copyLink } = useCopy("link");
  const can = boardActions(board, list);
  const main = mainAction(can);
  const open = <a href={board.path} aria-label={`Open ${board.name}`} />;
  return (
    <ListRow
      icon={
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center",
            board.state === "archived" && "opacity-50 grayscale",
          )}
        >
          <BoardDot color={board.color} className="size-3" />
        </span>
      }
      title={board.name}
      tag={
        board.error ? (
          <Badge variant="error" size="sm">
            Couldn&apos;t be opened
          </Badge>
        ) : board.id === list.current ? (
          <Badge variant="info" size="sm">
            You&apos;re here
          </Badge>
        ) : null
      }
      line={boardFacts(board).join(" · ")}
      note={
        (restore.error ?? board.error) ? (
          <p role={restore.error ? "alert" : undefined} className="text-xs break-words text-destructive-foreground">
            {restore.error?.message ?? board.error}
          </p>
        ) : null
      }
      action={
        main === "open" ? (
          <Button size="sm" variant="outline" render={open}>
            Open
          </Button>
        ) : main !== null ? (
          <Button
            size="sm"
            variant="outline"
            aria-label={main === "retry" ? `Try ${board.name} again` : `Restore ${board.name}`}
            disabled={restore.isPending}
            onClick={() => (board.moved && main === "restore" ? onAsk("turn-on") : restore.mutate(board.id))}
          >
            {main === "retry"
              ? restore.isPending
                ? "Trying…"
                : "Try again"
              : board.moved
                ? "Turn back on…"
                : restore.isPending
                  ? "Restoring…"
                  : "Restore"}
          </Button>
        ) : null
      }
      menu={
        <>
          {can.open && main !== "open" ? <MenuItem render={open}>Open</MenuItem> : null}
          {can.edit ? <MenuItem onClick={() => onAsk("edit")}>Name and colour…</MenuItem> : null}
          {can.download ? (
            <MenuItem
              render={<a href={exportHref(board.id)} download aria-label={`Download ${board.name} as a file`} />}
              onClick={() =>
                toastManager.add({
                  type: "info",
                  title: `Downloading ${board.name}`,
                  description: "Anyone with the file can read its tasks.",
                })
              }
            >
              Download as a file
            </MenuItem>
          ) : null}
          {/* By its id: the address it opens at has its name, which a rename changes. */}
          <MenuItem onClick={() => void copyLink(`${window.location.origin}${boardBasePath(board.id)}/`)}>
            Copy link
          </MenuItem>
          <MenuItem onClick={() => void copyFolder(board.folder)}>Copy folder path</MenuItem>
          {can.archive || can.lastOpen || can.delete ? <MenuSeparator /> : null}
          {can.archive || can.lastOpen ? (
            <MenuItem disabled={can.lastOpen || restore.isPending} onClick={() => onAsk("archive")}>
              <span className="flex flex-col">
                Archive…
                {can.lastOpen ? <span className="text-xs">It&apos;s your only open board</span> : null}
              </span>
            </MenuItem>
          ) : null}
          {can.delete ? (
            <MenuItem variant="destructive" disabled={restore.isPending} onClick={() => onAsk("delete")}>
              Delete…
            </MenuItem>
          ) : null}
        </>
      }
    />
  );
}

function BoardsList({ list }: { list: BoardList }) {
  // So "5m ago" doesn't stand still.
  useNow(30_000);
  const { active, archived } = boardGroups(list);
  // The page's own board isn't folded away, until the user folds it.
  const [unfolded, setUnfolded] = useState<boolean | null>(null);
  const showArchived = unfolded ?? archived.some(({ id }) => id === list.current);
  const [asking, setAsking] = useState<{ board: ListedBoard; what: Ask } | null>(null);
  const rows = (boards: ListedBoard[]) =>
    boards.map((board) => (
      <BoardRow key={board.id} board={board} list={list} onAsk={(what) => setAsking({ board, what })} />
    ));
  const close = () => setAsking(null);
  return (
    <>
      <ListRows label="Boards">{rows(active)}</ListRows>
      {archived.length > 0 ? (
        <button
          type="button"
          aria-expanded={showArchived}
          onClick={() => setUnfolded(!showArchived)}
          className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4 pointer-coarse:min-h-11"
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform motion-reduce:transition-none", showArchived && "rotate-90")}
          />
          Archived <span className="tabular-nums dim-70">{archived.length}</span>
        </button>
      ) : null}
      {showArchived && archived.length > 0 ? <ListRows label="Archived boards">{rows(archived)}</ListRows> : null}
      {asking?.what === "edit" ? <EditBoardDialog board={asking.board} list={list} onClose={close} /> : null}
      {asking?.what === "archive" ? <ArchiveBoardWindow board={asking.board} onClose={close} /> : null}
      {asking?.what === "delete" ? <DeleteBoardWindow board={asking.board} onClose={close} /> : null}
      {asking?.what === "turn-on" && asking.board.moved ? (
        <TurnBackOnWindow board={asking.board} moved={asking.board.moved} onClose={close} />
      ) : null}
    </>
  );
}

/** Settings › Boards: the boards of this server, and those that come in (docs/features/boards.md#the-boards-page). */
export function BoardsSection() {
  const boards = useBoards();
  const [making, setMaking] = useState(false);
  const manages = boards.data?.canManage === true;
  return (
    <>
      {manages ? <OldBoards /> : null}
      <SettingsSection
        id="server.boards.list"
        title="Boards"
        headerAction={
          manages ? (
            <span className="flex flex-wrap justify-end gap-2">
              <AddFromFile />
              <Button
                id={"server.boards.new" satisfies SettingId}
                size="xs"
                variant="outline"
                onClick={() => setMaking(true)}
              >
                <PlusIcon /> New board…
              </Button>
            </span>
          ) : null
        }
      >
        {boards.data ? (
          <BoardsList list={boards.data} />
        ) : boards.error ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
            <p role="alert" className="min-w-0 flex-1 text-xs text-muted-foreground">
              Couldn&apos;t load the boards. {boards.error.message}
            </p>
            <Button size="sm" variant="outline" disabled={boards.isFetching} onClick={() => void boards.refetch()}>
              {boards.isFetching ? "Trying…" : "Try again"}
            </Button>
          </div>
        ) : (
          <SettingsNote>Loading boards...</SettingsNote>
        )}
      </SettingsSection>
      {making && boards.data ? <NewBoardDialog list={boards.data} onClose={() => setMaking(false)} /> : null}
    </>
  );
}
