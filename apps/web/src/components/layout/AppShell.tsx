import { type BoardSnapshot, type KeybindingCommand, storageKey, type TaskDetail } from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, type ReactNode, useEffect, useEffectEvent, useRef } from "react";
import { CommandPalette } from "~/components/command/CommandPalette";
import {
  useCloseTask,
  useOpenTask,
  useSelectedTaskId,
  useSetTaskExpanded,
  useTaskExpanded,
} from "~/components/board/boardNavigation";
import { ReleaseNotesHost } from "~/components/desktop/ReleaseNotesHost";
import { UpdatePill } from "~/components/desktop/UpdatePill";
import { useNotificationDelivery } from "~/components/notifications/useNotificationDelivery";
import { AppDialogs } from "~/components/settings/AppDialogs";
import { ThemeEditorHost } from "~/components/settings/theme/ThemeEditorHost";
import { isEditorPath } from "~/components/settings/shell/settingsNav.logic";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { useFillTimeZone } from "~/components/settings/useFillTimeZone";
import { AppSidebar } from "~/components/sidebar/AppSidebar";
import { Sidebar, SidebarInset, SidebarProvider, SidebarRail, useSidebar } from "~/components/ui/sidebar";
import type { SidebarSizing } from "~/components/ui/sidebarState";
import { pagePath } from "~/lib/boardAddress";
import { isReadOnly } from "~/state/connection";
import { usePastedMcpName } from "~/state/fleet";
import { queryKeys, useBoardEvents } from "~/state/queries";
import {
  anyDialogOpen,
  type DeletableTask,
  useDialogs,
  useFilterPanel,
  usePalette,
  useSidebarSizing,
} from "~/state/ui";
import { closeTaskWindow, dockTaskWindow } from "~/components/task/taskWindowExit";
import { useJumpToOpenTask } from "~/components/task/useJumpToOpenTask";
import { closeAppWindow } from "./AppRouteModal";
import { isAppModalPath } from "./appModal.logic";
import { ArchivedBanner } from "~/components/boards/ArchivedBanner";
import { sidebarMayBe } from "~/hooks/resizeWidth.logic";
import { OfflineBanner } from "./OfflineBanner";
import { IS_MAC, isEditableTarget, isInsidePopup, isRecordingShortcut } from "./keyboard";
import { resolveCommand, runsImmediately } from "./keyboard.logic";
import { PendingRunOn } from "~/components/task/RunOnSetUp";
import { useResolvedKeybindings } from "./useKeybindings";

const SIDEBAR_WIDTH_STORAGE_KEY = storageKey("sidebar-width");
const SIDEBAR_MIN_WIDTH = 208;
/** The main area keeps at least this much room when the sidebar is dragged wider, or the window is made narrower. */
const MAIN_CONTENT_MIN_WIDTH = 480;
/** The widest the sidebar is drawn in this window. The width that was chosen stays, for a wider one. */
const SIDEBAR_ROOM = {
  "--sidebar-max": `max(${SIDEBAR_MIN_WIDTH}px, 100vw - env(safe-area-inset-left) - env(safe-area-inset-right) - ${MAIN_CONTENT_MIN_WIDTH}px)`,
} as CSSProperties;

/** What the main area keeps clear at its right for a phone on its side (`[data-slot="sidebar-inset"]` in index.css). */
function mainEndInset(wrapper: HTMLElement): number {
  const main = wrapper.querySelector("[data-slot='sidebar-inset']");
  return main ? Number.parseFloat(getComputedStyle(main).paddingRight) || 0 : 0;
}

const saveSidebarSizing = (sizing: SidebarSizing) => useSidebarSizing.setState(sizing);

/**
 * The frame every page shares: the projects sidebar (full, a rail or hidden; a sheet on narrow windows), the main area, the
 * palette, the app dialogs, live sync and the app-wide shortcuts. `background` is set while a window (Settings,
 * Stats) is open over it: the sidebar and the main area are then inert. `onBack` is what Escape does when nothing
 * nearer the focus wants it; null when it does nothing. `newTaskProjectId` is where N puts a new task.
 */
export function AppShell({
  background = false,
  onBack,
  newTaskProjectId,
  children,
}: {
  background?: boolean;
  onBack: (() => unknown) | null;
  newTaskProjectId?: string | null;
  children: ReactNode;
}) {
  useBoardEvents();
  useNotificationDelivery();
  useFillTimeZone();
  usePastedMcpName();
  const sizing = useSidebarSizing();

  return (
    <SidebarProvider
      className="h-dvh! min-h-0! pt-[env(safe-area-inset-top)]"
      style={SIDEBAR_ROOM}
      hasRail
      sizing={sizing}
      onSizingChange={saveSidebarSizing}
    >
      <Sidebar
        side="left"
        collapsible="offcanvas"
        data-app-sidebar=""
        role="navigation"
        aria-label="Projects"
        inert={background}
        resizable={{
          minWidth: SIDEBAR_MIN_WIDTH,
          maxWidth: 480,
          storageKey: SIDEBAR_WIDTH_STORAGE_KEY,
          shouldAcceptWidth: ({ currentWidth, nextWidth, notch, wrapper }) =>
            sidebarMayBe({
              current: currentWidth,
              next: nextWidth,
              window: wrapper.clientWidth,
              notch,
              endInset: mainEndInset(wrapper),
              min: MAIN_CONTENT_MIN_WIDTH,
            }),
        }}
      >
        <AppSidebar />
        <SidebarRail />
      </Sidebar>
      <SidebarInset className="min-h-0 overflow-hidden" inert={background}>
        <OfflineBanner />
        <ArchivedBanner />
        <div className="flex min-h-0 min-w-0 flex-1 flex-row">{children}</div>
      </SidebarInset>
      <GlobalKeybindings onBack={onBack} newTaskProjectId={newTaskProjectId ?? undefined} />
      <CommandPalette />
      <AppDialogs />
      <ThemeEditorHost />
      <UpdatePill />
      <ReleaseNotesHost />
      <PendingRunOn />
    </SidebarProvider>
  );
}

/**
 * The card a key event came from: a board card with focus, or a row of the list, whose title has it. Not from another
 * control inside one.
 */
function focusedCardId(target: EventTarget | null): string | null {
  if (!(target instanceof HTMLElement)) return null;
  const card = target.matches("[data-row-title]") ? target.closest<HTMLElement>("[data-task-card]") : target;
  return card?.dataset.taskCard ?? null;
}

const pickDeletable = ({ id, number, numberPrefix, title, kind, hold }: DeletableTask): DeletableTask => ({
  id,
  number,
  numberPrefix,
  title,
  kind,
  hold,
});

/**
 * App-wide shortcuts, from the registry in `packages/contracts/src/keybindings.ts` with the user's overrides applied
 * (Settings → Keybindings). By default Ctrl/Cmd+K opens the palette, Ctrl/Cmd+, opens Settings, N starts a new
 * task (in the scoped project), J jumps to the open task's card on the board, Esc goes back (closes the detail panel,
 * or the Settings or Stats window), Ctrl/Cmd+B shrinks the sidebar to its rail of icons or shows it in full, Ctrl/Cmd+Shift+B hides
 * it or brings it back and Ctrl/Cmd+Alt+B closes the task panel or reopens the last task.
 * A component, not a hook, so it sits inside the SidebarProvider.
 *
 * It listens in the capture phase because card controls stop their keydowns from bubbling, which
 * would otherwise hide every shortcut while one of them has focus. Ctrl/Cmd+K runs right away.
 * The rest must still yield to anything nearer the focus (inline inputs, plan editors, menus), and
 * those signal that with `preventDefault`, so they wait until the event has finished dispatching
 * and run only if nothing called it. A plain `stopPropagation` doesn't count as a claim.
 * They therefore can't `preventDefault` themselves, which is fine for the default keys: none has a default action
 * outside text fields.
 */
function GlobalKeybindings({
  onBack,
  newTaskProjectId,
}: {
  onBack: (() => unknown) | null;
  newTaskProjectId: string | undefined;
}) {
  const openSettings = useOpenSettings();
  const selectedTaskId = useSelectedTaskId();
  const jumpToTask = useJumpToOpenTask();
  const openTask = useOpenTask();
  const closeTask = useCloseTask();
  const expanded = useTaskExpanded();
  const setExpanded = useSetTaskExpanded();
  const { toggleSidebar, toggleSidebarHidden } = useSidebar();
  // The task the panel last showed, which panel.toggle reopens.
  const lastTaskId = useRef(selectedTaskId);
  useEffect(() => {
    if (selectedTaskId) lastTaskId.current = selectedTaskId;
  }, [selectedTaskId]);
  const bindings = useResolvedKeybindings();
  const queryClient = useQueryClient();
  /** What the confirmation needs of a task: from the board, or the panel's detail for an archived one. */
  const deletable = (id: string): DeletableTask | undefined =>
    queryClient.getQueryData<BoardSnapshot>(queryKeys.board)?.tasks.find((t) => t.id === id) ??
    queryClient.getQueryData<TaskDetail>(queryKeys.task(id));
  const run = (command: KeybindingCommand, target: EventTarget | null) => {
    const palette = usePalette.getState();
    switch (command) {
      case "palette.open":
        if (!palette.open) palette.openPalette();
        return;
      case "filter.open":
        // The filters are the board's: off it, as on the social feed, there is no field to open, and under the task window
        // it couldn't be seen.
        if (pagePath() === "/" && !expanded) useFilterPanel.getState().setOpen(true);
        return;
      case "idea.new":
        if (isReadOnly()) return;
        palette.openPalette({ kind: "new-task", projectId: newTaskProjectId });
        return;
      case "settings.open":
        // A toggle: in Settings it closes the window, though not from an editor, whose form it would drop.
        if (!pagePath().startsWith("/settings")) openSettings();
        else if (!isEditorPath(pagePath())) closeAppWindow();
        return;
      case "back":
        onBack?.();
        return;
      case "task.reveal":
        if (selectedTaskId) jumpToTask(selectedTaskId);
        return;
      case "sidebar.toggle":
        toggleSidebar();
        return;
      case "sidebar.hide":
        toggleSidebarHidden();
        return;
      case "panel.toggle":
        // The panel behind a window stays as it is.
        if (isAppModalPath(pagePath())) return;
        // Off the board (the social feed) the selected task is the one the board was left on: reopen it. From the task
        // window it closes the task once the window has animated out.
        if (selectedTaskId && pagePath() === "/") {
          if (!(expanded && closeTaskWindow())) void closeTask();
        } else if (lastTaskId.current) void openTask(lastTaskId.current, { reveal: false });
        return;
      case "panel.expand":
        // The window animates out before the task docks (see TaskWindow).
        if (expanded) dockTaskWindow();
        else void setExpanded(true);
        return;
      case "task.delete": {
        if (isReadOnly()) return;
        const cardId = focusedCardId(target);
        const task = deletable(cardId ?? selectedTaskId ?? "");
        if (!task) return;
        // The panel closes once it is confirmed, as the menu's Delete… does; a card's panel stays put.
        const onDeleted =
          task.id === selectedTaskId
            ? () => {
                if (!(expanded && closeTaskWindow())) void closeTask();
              }
            : undefined;
        useDialogs.getState().openDeleteTask([pickDeletable(task)], onDeleted);
        return;
      }
      default:
        command satisfies never;
    }
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || isRecordingShortcut(event.target)) return;
    const palette = usePalette.getState();
    const dialogs = useDialogs.getState();
    const settingsOpen = pagePath().startsWith("/settings");
    const command = resolveCommand(
      event,
      {
        editableFocus: isEditableTarget(event.target),
        popupFocus: isInsidePopup(event.target),
        overlayOpen: palette.open,
        paletteOpen: palette.open,
        dialogOpen: anyDialogOpen(dialogs),
        settingsOpen,
        // On the board only: behind a window the panel still shows, but its shortcuts are off.
        panelOpen: selectedTaskId !== null && pagePath() === "/",
        cardFocus: focusedCardId(event.target) !== null,
        canGoBack: onBack !== null,
      },
      IS_MAC,
      bindings,
    );
    if (command === null) return;
    if (runsImmediately(command, bindings)) {
      event.preventDefault();
      run(command, event.target);
      return;
    }
    // A timeout rather than a microtask: microtasks run between listeners, before the bubble phase.
    setTimeout(() => {
      if (event.defaultPrevented) return;
      run(command, event.target);
    }, 0);
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener, { capture: true });
    return () => window.removeEventListener("keydown", listener, { capture: true });
  }, []);
  return null;
}
