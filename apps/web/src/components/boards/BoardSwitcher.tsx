import { CheckIcon, ChevronsUpDownIcon, LayoutListIcon } from "lucide-react";
import { BoardDot } from "~/components/boards/BoardDot";
import { switcherBoards } from "~/components/boards/boards.logic";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Button } from "~/components/ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { goToBoard, useBoards } from "~/state/boards";

/** The top bar's title: which board is open, and the others to go to. Just "Board" while the server has only one. */
export function BoardSwitcher() {
  const list = useBoards().data;
  const openSettings = useOpenSettings();
  const boards = list ? switcherBoards(list, list.current) : null;
  const open = boards?.find(({ id }) => id === list?.current);
  if (!boards || !open) return "Board";
  return (
    <Menu>
      <MenuTrigger
        render={
          // Pulled back by its own padding, so the dot lines up where the plain title starts.
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Board: ${open.name}. Switch to another`}
            className="-ms-2 min-w-0 shrink px-[calc(--spacing(2)-1px)] text-sm"
          />
        }
      >
        <BoardDot color={open.color} />
        <span className="max-w-64 min-w-0 truncate max-sm:max-w-28">{open.name}</span>
        <ChevronsUpDownIcon className="size-3.5!" />
      </MenuTrigger>
      <MenuPopup align="start" className="w-64">
        <MenuGroup>
          <MenuGroupLabel>Boards</MenuGroupLabel>
          {boards.map((board) => (
            <MenuItem
              key={board.id}
              aria-current={board.id === open.id ? "true" : undefined}
              onClick={() => board.id !== open.id && goToBoard(board)}
            >
              <BoardDot color={board.color} />
              <span className="min-w-0 flex-1 truncate">{board.name}</span>
              {board.state === "failed" ? <span className="text-xs text-destructive">Can&apos;t open</span> : null}
              {board.state === "archived" ? <span className="text-xs text-muted-foreground">Archived</span> : null}
              {board.id === open.id ? <CheckIcon className="size-3.5!" /> : null}
            </MenuItem>
          ))}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem onClick={() => openSettings("server.boards")}>
          <LayoutListIcon /> Manage boards
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
