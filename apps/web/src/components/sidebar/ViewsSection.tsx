import type { SavedView } from "@repo/contracts";
import { BookmarkIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useApplyFilterParams, useBoardFilterParams } from "~/components/board/boardNavigation";
import { Button } from "~/components/ui/button";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, useSidebar } from "~/components/ui/sidebar";
import { activeView } from "~/components/views/views.logic";
import { queryKeys } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { useSavedViews, useViewActions } from "~/state/views";

/** "Views": the saved filter sets. Click one to apply it; rename and delete show on hover. Hidden until one is saved. */
export function ViewsSection() {
  const [expanded, setExpanded] = useState(true);
  const views = useSavedViews();
  const params = useBoardFilterParams();
  const { isMobile, setOpenMobile } = useSidebar();
  useFreshViews();
  if (views.length === 0) return null;

  return (
    <SidebarGroup>
      <CollapsibleSectionHeader
        expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        accessory={<span className="shrink-0 text-2xs tabular-nums">{views.length}</span>}
      >
        Views
      </CollapsibleSectionHeader>
      {expanded ? (
        <ViewsList
          views={views}
          active={activeView(views, params)}
          onPick={() => {
            if (isMobile) setOpenMobile(false);
          }}
        />
      ) : null}
    </SidebarGroup>
  );
}

/**
 * Views are a server setting with no live event: read them again when the window is back, so a view saved in another
 * window is on the list before this one edits it.
 */
export function useFreshViews() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [queryClient]);
}

/** The saved views as rows, in the sidebar or in the panel beside the rail. */
export function ViewsList({
  views,
  active,
  onPick,
  onRename,
}: {
  views: ReadonlyArray<SavedView>;
  active: SavedView | null;
  /** A view was applied. */
  onPick: () => void;
  /** The rename dialog is opening. */
  onRename?: () => void;
}) {
  const apply = useApplyFilterParams();
  const { remove } = useViewActions();
  return (
    <SidebarMenu>
      {views.map((view) => (
        <ViewRow
          key={view.id}
          view={view}
          active={view.id === active?.id}
          onApply={() => {
            void apply(view.filters);
            onPick();
          }}
          onRename={() => {
            onRename?.();
            useDialogs.getState().openViewDialog({ kind: "rename", viewId: view.id });
          }}
          onDelete={() => remove(view.id)}
        />
      ))}
    </SidebarMenu>
  );
}

function ViewRow({
  view,
  active,
  onApply,
  onRename,
  onDelete,
}: {
  view: SavedView;
  active: boolean;
  onApply: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  return (
    <li className="group/menu-item relative rounded-md" data-sidebar="menu-item" data-slot="sidebar-menu-item">
      <SidebarMenuButton isActive={active} onClick={onApply}>
        <BookmarkIcon className="size-4" />
        <span className="min-w-0 flex-1 truncate">{view.name}</span>
      </SidebarMenuButton>
      <div className="absolute end-1 top-1/2 flex -translate-y-1/2 items-center opacity-0 group-has-focus-visible/menu-item:opacity-100 [@media(hover:none)]:group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100">
        <Button variant="ghost-muted" size="icon-xs" aria-label={`Rename view ${view.name}`} onClick={onRename}>
          <PencilIcon className="size-3.5" />
        </Button>
        <Button variant="ghost-muted" size="icon-xs" aria-label={`Delete view ${view.name}`} onClick={onDelete}>
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>
    </li>
  );
}
