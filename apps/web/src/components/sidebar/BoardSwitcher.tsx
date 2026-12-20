import { CheckIcon, ChevronsUpDownIcon, LayoutListIcon } from "lucide-react";
import { BoardDot } from "~/components/boards/BoardDot";
import { switcherBoards } from "~/components/boards/boards.logic";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { SidebarMenuButton } from "~/components/ui/sidebar";
import { goToBoard, useBoards } from "~/state/boards";

/** Which board is open, and the others to go to. Not there while the server has only one. */
export function BoardSwitcher() {
  const list = useBoards().data;
  const openSettings = useOpenSettings();
  const boards = list ? switcherBoards(list, list.current) : null;
  const open = boards?.find(({ id }) => id === list?.current);
  if (!boards || !open) return null;
  return (
    <Menu>
      <MenuTrigger
        render={
          <SidebarMenuButton
            aria-label={`Board: ${open.name}. Switch to another`}
            className="text-sidebar-foreground"
          />
        }
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <BoardDot color={open.color} />
        </span>
        <span className="min-w-0 flex-1 truncate">{open.name}</span>
        <ChevronsUpDownIcon className="size-3.5! opacity-70" />
      </MenuTrigger>
      <MenuPopup align="start" className="w-(--anchor-width) min-w-56">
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
