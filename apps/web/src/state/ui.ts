import {
  storageKey,
  type AgentHarness,
  type AgentSessionSnapshot,
  type CustomHandoff,
  type MergeMethod,
  type PlanDepth,
  type NotifiedTask,
  type SessionPermissions,
  type TaskResolution,
  type TaskStatus,
  type TaskSummary,
} from "@repo/contracts";
import { onBoardFound } from "~/lib/boardAddress";
import { boardStorage } from "~/lib/boardStorage";
import { create } from "zustand";
import type { BoardSearch } from "~/router";
import { persist } from "zustand/middleware";
import type { CategoryId } from "~/components/filter/filterSuggest.logic";
import type { PickResolution } from "~/components/task/CloseTaskDialog";
import {
  pickRange,
  returnPicked,
  setPicked,
  togglePicked,
  type Picked,
  type TakenFromPick,
} from "~/components/board/boardSelection.logic";
import {
  DEFAULT_CARD_LAYOUT,
  normalizeCardLayout,
  sameCardLayout,
  type CardLayout,
} from "~/components/board/cardLayout.logic";
import { toggleCell, toggleColumn, type CollapseState } from "~/components/board/columnCollapse.logic";
import { defaultColumnSort, type ColumnSort, type ColumnSorts } from "~/components/board/columnSort.logic";
import {
  DEFAULT_COLLAPSE,
  DEFAULT_PINNED_LANE_HEIGHT,
  migrateBoardView,
  type PinnedLaneHeight,
} from "./boardView.logic";
import {
  DEFAULT_STAGE_BANNER,
  isStageBannerChoice,
  type StageBannerChoice,
} from "~/components/stage/stageBanner.logic";
import {
  foldedByDefault,
  isFolded,
  moveBlock,
  moveBlockToColumn,
  moveRow,
  moveRowToGroup,
  normalizeSectionLayout,
  type BlockId,
  type GroupId,
  type PartId,
  type RowId,
  type SectionLayout,
} from "~/components/task/pageLayout.logic";
import { SECTION_IDS, type SectionColumn, type SectionId } from "~/components/task/sections.logic";
import {
  DEFAULT_PINS,
  migrateTaskPanelPrefs,
  togglePin,
  type PinnableAction,
} from "~/components/task/taskActions.logic";
import {
  readListView,
  withFolded,
  type ListSort,
  type ListTab,
  type SavedListView,
  type TasksView,
} from "~/components/list/list.logic";
import { DEFAULT_SIDEBAR_SIZING, readSidebarSizing, type SidebarSizing } from "~/components/ui/sidebarState";
import { DEFAULT_APPEARANCE_PREFS, normalizeAppearancePrefs, type AppearancePrefs } from "~/theme/appearance.logic";

/** Persisted board view preferences. The filters are not here: they are the board's URL params. */
interface BoardViewState extends CollapseState {
  /** The priority lane sticks below the column header while the board scrolls. */
  pinPriorityLane: boolean;
  /** The most the stuck priority lane may take of the viewport. */
  pinnedLaneHeight: PinnedLaneHeight;
  /** Epic bands folded to their header, by epic id. */
  collapsedEpics: Record<string, true>;
  /** Each column's card order; a column left out has its default (see columnSort.logic). */
  columnSorts: ColumnSorts;
  setPinPriorityLane: (value: boolean) => void;
  setPinnedLaneHeight: (value: PinnedLaneHeight) => void;
  setColumnSort: (status: TaskStatus, sort: ColumnSort) => void;
  /** `mixed`: some shown project differs from the column, so the header collapses them all. */
  toggleColumnCollapsed: (status: TaskStatus, mixed: boolean) => void;
  /** `rowId`: a project id for its loose cards, or an epic id for its band. */
  toggleCellCollapsed: (rowId: string, status: TaskStatus) => void;
  toggleEpicCollapsed: (epicId: string) => void;
  /** Drops collapsed epics that are no longer on the board. */
  pruneCollapsedEpics: (epicIds: ReadonlySet<string>) => void;
}

export const useBoardView = create<BoardViewState>()(
  persist(
    (set) => ({
      pinPriorityLane: false,
      pinnedLaneHeight: DEFAULT_PINNED_LANE_HEIGHT,
      collapsedEpics: {},
      columnSorts: {},
      ...DEFAULT_COLLAPSE,
      setPinPriorityLane: (pinPriorityLane) => set({ pinPriorityLane }),
      setPinnedLaneHeight: (pinnedLaneHeight) => set({ pinnedLaneHeight }),
      setColumnSort: (status, sort) =>
        set(({ columnSorts }) => {
          // A column back on its default isn't stored, so a later change of default reaches it.
          const next: Partial<Record<TaskStatus, ColumnSort>> = { ...columnSorts, [status]: sort };
          if (sort === defaultColumnSort(status)) delete next[status];
          return { columnSorts: next };
        }),
      toggleColumnCollapsed: (status, mixed) => set((s) => toggleColumn(s, status, mixed)),
      toggleCellCollapsed: (rowId, status) => set((s) => toggleCell(s, rowId, status)),
      toggleEpicCollapsed: (epicId) =>
        set(({ collapsedEpics: { [epicId]: was, ...rest } }) => ({
          collapsedEpics: was ? rest : { ...rest, [epicId]: true },
        })),
      pruneCollapsedEpics: (epicIds) =>
        set(({ collapsedEpics }) => {
          const kept = Object.keys(collapsedEpics).filter((id) => epicIds.has(id));
          return kept.length === Object.keys(collapsedEpics).length
            ? {}
            : { collapsedEpics: Object.fromEntries(kept.map((id) => [id, true as const])) };
        }),
    }),
    {
      name: "board-view",
      storage: boardStorage(),
      version: 4,
      migrate: migrateBoardView,
      partialize: ({
        pinPriorityLane,
        pinnedLaneHeight,
        collapsedEpics,
        columnSorts,
        collapsedColumns,
        cellOverrides,
      }) => ({
        pinPriorityLane,
        pinnedLaneHeight,
        collapsedEpics,
        columnSorts,
        collapsedColumns,
        cellOverrides,
      }),
    },
  ),
);

/** Cards picked to act on together (see boardSelection.logic). Not persisted: a pick is for the moment. */
interface BoardPickState extends Picked {
  togglePicked: (taskId: string) => void;
  /** Picks every card from the last picked one to this one (see `pickRange`). */
  pickRange: (shown: readonly string[], taskId: string, options?: { from?: string | null; add?: boolean }) => void;
  /** Adds all of these, or takes them out. */
  setPicked: (taskIds: readonly string[], on: boolean) => void;
  /** Puts back what `setPicked` took out for a change the server then refused. */
  returnPicked: (change: TakenFromPick) => void;
  clearPicked: () => void;
}

export const useBoardPick = create<BoardPickState>()((set) => ({
  picked: [],
  anchor: null,
  togglePicked: (taskId) => set((s) => togglePicked(s, taskId)),
  pickRange: (shown, taskId, options) => set((s) => pickRange(s, shown, taskId, options)),
  setPicked: (taskIds, on) => set((s) => setPicked(s, taskIds, on)),
  returnPicked: (change) => set((s) => returnPicked(s, change)),
  clearPicked: () => set((s) => (s.picked.length ? { picked: [], anchor: null } : s)),
}));

/** How one planning session for several tasks starts: in a machine's T3 Code, in one of its CLIs, or from a copied prompt. */
export type PlanStart = "t3-code" | AgentHarness | "copy";

/**
 * Persisted look-and-feel choices that live in the browser rather than server settings. The contrast, glass,
 * animation and font prefs are applied to the page by theme/appearance.ts; the theme itself is in hooks/useTheme.ts.
 */
interface AppearanceState extends AppearancePrefs {
  /** Art behind the sidebar brand row. Stored values are re-validated on hydration. */
  banner: StageBannerChoice;
  setBanner: (banner: StageBannerChoice) => void;
  /** Opening a task from outside the board (search, a link, a notification) scrolls the board to its card. */
  scrollToTask: boolean;
  setScrollToTask: (value: boolean) => void;
  /** Cards in Review offer Merge beside their pull request. Fix in is there either way. */
  mergeOnCards: boolean;
  setMergeOnCards: (value: boolean) => void;
  /** Sets one or more of the prefs; values are clamped to their ranges. */
  setPrefs: (prefs: Partial<AppearancePrefs>) => void;
}

const prefsOf = (s: AppearancePrefs): AppearancePrefs => ({
  contrast: s.contrast,
  glassOpacity: s.glassOpacity,
  panelAnimationMs: s.panelAnimationMs,
  boardMotion: s.boardMotion,
  windowZoom: s.windowZoom,
  fontSans: s.fontSans,
  fontMono: s.fontMono,
  fontSize: s.fontSize,
});

export const useAppearance = create<AppearanceState>()(
  persist(
    (set) => ({
      banner: DEFAULT_STAGE_BANNER,
      setBanner: (banner) => set({ banner }),
      scrollToTask: true,
      setScrollToTask: (scrollToTask) => set({ scrollToTask }),
      mergeOnCards: false,
      setMergeOnCards: (mergeOnCards) => set({ mergeOnCards }),
      ...DEFAULT_APPEARANCE_PREFS,
      setPrefs: (prefs) => set((s) => normalizeAppearancePrefs({ ...prefsOf(s), ...prefs })),
    }),
    {
      name: storageKey("appearance"),
      partialize: (s) => ({
        banner: s.banner,
        scrollToTask: s.scrollToTask,
        mergeOnCards: s.mergeOnCards,
        ...prefsOf(s),
      }),
      // Saves from before these prefs have none; a hand-edited one may be out of range.
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<AppearanceState>;
        return {
          ...current,
          ...saved,
          ...normalizeAppearancePrefs({ ...prefsOf(current), ...saved }),
          banner: isStageBannerChoice(saved.banner) ? saved.banner : DEFAULT_STAGE_BANNER,
        };
      },
    },
  ),
);

/**
 * A request to bring a task's card into view on the board, made when a task is opened from outside the board or by
 * the panel's jump action. The board acts on it once it can show the card. `nonce` repeats a reveal of the same
 * task; `at` lets a request nobody could fulfil expire rather than fire on some later board. `explicit` marks one the
 * user asked for (it ignores the scroll setting and explains itself when the card can't be shown). Not persisted.
 */
interface RevealState {
  request: { taskId: string; nonce: number; at: number; explicit: boolean } | null;
  requestReveal: (taskId: string, options?: { explicit?: boolean }) => void;
  /** The board is done with a request (shown, hidden or expired), so a remounted board doesn't act on it again. */
  consumeReveal: (nonce: number) => void;
}

let revealNonce = 0;

export const useReveal = create<RevealState>()((set) => ({
  request: null,
  requestReveal: (taskId, options) => {
    const explicit = options?.explicit ?? false;
    if (!explicit && !useAppearance.getState().scrollToTask) return;
    set({ request: { taskId, nonce: ++revealNonce, at: Date.now(), explicit } });
  },
  consumeReveal: (nonce) => set((s) => (s.request?.nonce === nonce ? { request: null } : {})),
}));

/** Persisted task panel preferences. */
interface TaskPanelPrefsState {
  /** More-menu actions pinned beside the title. Stored values are re-validated by normalizePins. */
  pinnedActions: PinnableAction[];
  togglePinnedAction: (id: PinnableAction) => void;
  /** The page's order, groups, hidden parts, folding and window columns. Read through useSectionLayout, which re-validates them. */
  sections: Partial<SectionLayout>;
  /**
   * Collapsed sections the side nav opened by jumping to them, for as long as the task stays open. Not persisted: the
   * saved collapse choices apply to every task, and a jump isn't one.
   */
  openedForVisit: SectionId[];
  openForVisit: (id: SectionId) => void;
  endVisit: () => void;
  /** The section's header: opens or folds it. Folding one a jump opened only takes the jump back. */
  toggleSection: (id: SectionId) => void;
  setAllSectionsCollapsed: (collapsed: boolean) => void;
  moveBlock: (id: BlockId, over: BlockId) => void;
  /** Puts a block in the task window's other column, at `over`'s place or after the column's last block. */
  moveBlockToColumn: (id: BlockId, column: SectionColumn, over?: BlockId) => void;
  moveRow: (id: RowId, over: RowId) => void;
  moveRowToGroup: (id: RowId, group: GroupId, over?: RowId) => void;
  /** Puts back the order, groups and columns of `layout`: a drag that was cancelled. */
  restoreSections: (layout: SectionLayout) => void;
  setPartHidden: (id: PartId, hidden: boolean) => void;
  showAllSections: () => void;
  resetSections: () => void;
  /** The Sail section's run list folded to the runs that need you, on every task. */
  runsFolded: boolean;
  setRunsFolded: (folded: boolean) => void;
  /** The strip of section icons on the right edge of the task's details (TaskSectionNav). */
  showSideNav: boolean;
  setShowSideNav: (show: boolean) => void;
}

export const useTaskPanelPrefs = create<TaskPanelPrefsState>()(
  persist(
    (set) => {
      const updateSections = (update: (layout: SectionLayout) => Partial<SectionLayout>) =>
        set((s) => {
          const layout = normalizeSectionLayout(s.sections);
          return { sections: { ...layout, ...update(layout) } };
        });
      return {
        pinnedActions: [...DEFAULT_PINS],
        togglePinnedAction: (id) => set((s) => ({ pinnedActions: togglePin(s.pinnedActions, id) })),
        sections: {},
        openedForVisit: [],
        openForVisit: (id) =>
          set((s) => (s.openedForVisit.includes(id) ? s : { openedForVisit: [...s.openedForVisit, id] })),
        endVisit: () => set((s) => (s.openedForVisit.length ? { openedForVisit: [] } : s)),
        toggleSection: (id) =>
          set((s) => {
            const layout = normalizeSectionLayout(s.sections);
            const folded = isFolded(layout, id);
            const opened = s.openedForVisit.includes(id);
            const openedForVisit = opened ? s.openedForVisit.filter((o) => o !== id) : s.openedForVisit;
            if (opened && folded) return { openedForVisit };
            const collapsed = { ...layout.collapsed };
            // Going back to the default clears the choice, so a later change to the default still reaches it.
            if (!folded === foldedByDefault(id)) delete collapsed[id];
            else collapsed[id] = !folded;
            return { openedForVisit, sections: { ...layout, collapsed } };
          }),
        setAllSectionsCollapsed: (collapsed) => {
          set({ openedForVisit: [] });
          updateSections(() => ({ collapsed: Object.fromEntries(SECTION_IDS.map((id) => [id, collapsed])) }));
        },
        moveBlock: (id, over) => updateSections((l) => moveBlock(l, id, over)),
        moveBlockToColumn: (id, column, over) => updateSections((l) => moveBlockToColumn(l, id, column, over)),
        moveRow: (id, over) => updateSections((l) => moveRow(l, id, over)),
        moveRowToGroup: (id, group, over) => updateSections((l) => moveRowToGroup(l, id, group, over)),
        restoreSections: ({ blocks, columns, rows }) => updateSections(() => ({ blocks, columns, rows })),
        setPartHidden: (id, hidden) =>
          updateSections((l) => ({ hidden: hidden ? [...l.hidden, id] : l.hidden.filter((h) => h !== id) })),
        showAllSections: () => updateSections(() => ({ hidden: [] })),
        resetSections: () => set({ sections: {}, openedForVisit: [] }),
        runsFolded: false,
        setRunsFolded: (runsFolded) => set({ runsFolded }),
        showSideNav: false,
        setShowSideNav: (showSideNav) => set({ showSideNav }),
      };
    },
    {
      name: storageKey("task-panel"),
      version: 4,
      migrate: migrateTaskPanelPrefs,
      // A store saved before runsFolded existed merges over the defaults: unfolded.
      partialize: ({ pinnedActions, sections, runsFolded, showSideNav }) => ({
        pinnedActions,
        sections,
        runsFolded,
        showSideNav,
      }),
    },
  ),
);

/** The validated section layout. Memoised on the stored object so selectors stay referentially stable. */
const NO_LAYOUT = {};
const layoutCache = new WeakMap<object, SectionLayout>();
export function useSectionLayout(): SectionLayout {
  // A damaged save can hold anything here.
  const stored = useTaskPanelPrefs((s) => (s.sections && typeof s.sections === "object" ? s.sections : NO_LAYOUT));
  let layout = layoutCache.get(stored);
  if (!layout) {
    layout = normalizeSectionLayout(stored);
    layoutCache.set(stored, layout);
  }
  return layout;
}

/** Command palette entry points. Views are pushed onto a stack inside the palette. */
export type PaletteIntent =
  | { kind: "root" }
  | { kind: "add-project" }
  /** A task for the Backlog: just a title and description. `epicId` puts it in that epic. */
  | { kind: "new-task"; projectId?: string; epicId?: string }
  /** An epic, which groups tasks. */
  | { kind: "new-epic"; projectId?: string }
  /** A task that opens with the plan editor, to land in Planned. */
  | { kind: "new-planned-task"; projectId?: string; epicId?: string }
  | { kind: "go-to-task" };

interface PaletteState {
  open: boolean;
  intent: PaletteIntent;
  /** Last project used for new tasks, preselected next time. */
  lastProjectId: string | null;
  openPalette: (intent?: PaletteIntent) => void;
  closePalette: () => void;
  setLastProjectId: (id: string) => void;
}

export const usePalette = create<PaletteState>()(
  persist(
    (set) => ({
      open: false,
      intent: { kind: "root" },
      lastProjectId: null,
      openPalette: (intent = { kind: "root" }) => set({ open: true, intent }),
      closePalette: () => set({ open: false }),
      setLastProjectId: (lastProjectId) => set({ lastProjectId }),
    }),
    { name: "palette", storage: boardStorage(), partialize: ({ lastProjectId }) => ({ lastProjectId }) },
  ),
);

interface FilterFieldState {
  open: boolean;
  /** The kind of filter whose choices the panel shows. A phone starts with the list of kinds. */
  category: CategoryId;
  setOpen: (open: boolean) => void;
  setCategory: (category: CategoryId) => void;
}

/** The filter field in the top bar, which its shortcut and a phone's chips open from elsewhere. */
export const useFilterPanel = create<FilterFieldState>()((set) => ({
  open: false,
  category: "label",
  setOpen: (open) => set({ open }),
  setCategory: (category) => set({ category }),
}));

/**
 * The board's last project scope, so a restart (the desktop shell always loads the bare board URL) can put it back.
 * The URL's `?project=` stays the source of truth while the app runs; this only seeds it on the first load. Empty is
 * every project. Per browser, like the other persisted view state.
 */
interface ProjectScopeState {
  projectIds: ReadonlyArray<string>;
  setProjectIds: (projectIds: ReadonlyArray<string>) => void;
}

export const useProjectScope = create<ProjectScopeState>()(
  persist(
    (set) => ({
      projectIds: [],
      setProjectIds: (projectIds) => set({ projectIds }),
    }),
    {
      name: "project-scope",
      storage: boardStorage(),
      // Stored data is untrusted: anything but a list of strings is no scope.
      merge: (persisted, current) => {
        const ids = (persisted as Partial<ProjectScopeState> | undefined)?.projectIds;
        const valid = Array.isArray(ids) && ids.every((id) => typeof id === "string");
        return { ...current, projectIds: valid ? ids : [] };
      },
      partialize: ({ projectIds }) => ({ projectIds }),
    },
  ),
);

onBoardFound(() => {
  for (const store of [useBoardView, usePalette, useProjectScope]) void store.persist.rehydrate();
});

/**
 * An image open in the preview. Opened from a task, it names the task, to load the image again when the task
 * changes, and the machine holding it, to say why one doesn't load.
 */
export interface ImagePreview {
  id: string;
  filename: string;
  taskId?: string | null;
  machineName?: string | null;
  /** The images it was opened among, itself included, in order: the preview steps through them and shows the captions. */
  gallery?: ReadonlyArray<GalleryImage>;
}

export interface GalleryImage {
  id: string;
  caption: string;
}

/** App-level dialogs opened from anywhere (header buttons, palette, panel menus). */
interface DialogsState {
  /**
   * What the open "Start in T3 Code" dialog starts a thread for: a task (with `fixLinkId`, to fix that PR link: "Fix in →";
   * with `preset`, a custom hand-off whose prompt, model and workspace it opens on).
   */
  t3Launch: { kind: "task"; taskId: string; fixLinkId?: string; preset?: CustomHandoff } | null;
  /**
   * The open "New Claude Code / Copilot session" dialog: the task and the CLI it starts, the PR link it fixes, or the
   * custom hand-off it opens on.
   */
  sessionLaunch: { taskId: string; harness: AgentHarness; fixLinkId?: string; preset?: CustomHandoff } | null;
  /** "Plan tasks…": the picker of the project's tasks to plan, and how the session that plans them starts. */
  planPicker: { projectId: string; start: PlanStart } | null;
  /** PR link whose merge dialog is open, from the panel or a card chip. */
  mergePr: { taskId: string; linkId: string } | null;
  /** Agent session the server wouldn't reopen because it is running, with the status it read. */
  sessionWarning: { taskId: string; linkId: string; snapshot: AgentSessionSnapshot | null } | null;
  /** The save or edit dialog for a saved view: `save` stores the board's current filters, `edit` changes the name and projects. */
  viewDialog: { kind: "save" } | { kind: "edit"; viewId: string } | null;
  /**
   * The desktop app's release notes: `update` after an update, with the version the user last saw (`since`), or
   * `history` from Settings.
   */
  releaseNotes: { mode: "update"; since: string } | { mode: "history" } | null;
  openReleaseNotes: (dialog: NonNullable<DialogsState["releaseNotes"]>) => void;
  closeReleaseNotes: () => void;
  openViewDialog: (dialog: NonNullable<DialogsState["viewDialog"]>) => void;
  closeViewDialog: () => void;
  openT3Launch: (taskId: string, fixLinkId?: string, preset?: CustomHandoff) => void;
  openPlanPicker: (projectId: string, start: PlanStart) => void;
  closePlanPicker: () => void;
  closeT3Launch: () => void;
  openSessionLaunch: (taskId: string, harness: AgentHarness, fixLinkId?: string, preset?: CustomHandoff) => void;
  closeSessionLaunch: () => void;
  openMergePr: (taskId: string, linkId: string) => void;
  closeMergePr: () => void;
  openSessionWarning: (warning: NonNullable<DialogsState["sessionWarning"]>) => void;
  closeSessionWarning: () => void;
  /** The "Close as done by / duplicate of…" picker for one task, or for the picked cards (done by only). */
  closeTaskAs: { tasks: Array<Pick<TaskSummary, "id" | "number" | "projectId">>; resolution: PickResolution } | null;
  openCloseTaskAs: (tasks: NonNullable<DialogsState["closeTaskAs"]>["tasks"], resolution: PickResolution) => void;
  closeCloseTaskAs: () => void;
  /** The confirmation before closing an epic whose open tasks close with it. */
  closeEpic: CloseEpicConfirm | null;
  openCloseEpic: (confirm: CloseEpicConfirm) => void;
  closeCloseEpic: () => void;
  /** The delete confirmation for one task or the picked cards; `onDeleted` runs once it is confirmed (the panel closes itself). */
  deleteTask: { tasks: DeletableTask[]; onDeleted?: () => void } | null;
  openDeleteTask: (tasks: DeletableTask[], onDeleted?: () => void) => void;
  closeDeleteTask: () => void;
  /** "Move to board…" for one task or the picked cards. */
  moveTasks: MovingTasks | null;
  openMoveTasks: (moving: MovingTasks) => void;
  closeMoveTasks: () => void;
  /** The pasted image open in the preview. */
  imagePreview: ImagePreview | null;
  openImagePreview: (image: ImagePreview) => void;
  closeImagePreview: () => void;
  /** "Start these tasks?": the tasks Sail is on for that wait for the owner's yes. */
  startTasks: boolean;
  openStartTasks: () => void;
  closeStartTasks: () => void;
  /** The tasks an agent approved with one yes of the owner's, from their notification. */
  approvedTasks: NotifiedTask[] | null;
  openApprovedTasks: (tasks: NotifiedTask[]) => void;
  closeApprovedTasks: () => void;
  /** The command whose request for a yes is open, by its id (ADR 0061). */
  commandAsk: string | null;
  openCommandAsk: (id: string) => void;
  closeCommandAsk: () => void;
}

/** An epic about to be closed, the open tasks that close with it, and the task it is closed against, if any. */
export interface CloseEpicConfirm {
  epic: Pick<TaskSummary, "id" | "number" | "numberPrefix">;
  open: Array<Pick<TaskSummary, "id" | "number" | "numberPrefix" | "title">>;
  resolution: TaskResolution;
  by: Pick<TaskSummary, "id" | "number" | "numberPrefix"> | null;
}

/** What the delete confirmation needs of a task. */
export type DeletableTask = Pick<TaskSummary, "id" | "number" | "title" | "kind"> &
  Partial<Pick<TaskSummary, "numberPrefix" | "hold">>;

/** Tasks about to move to another board. */
export interface MovingTasks {
  tasks: Array<Pick<TaskSummary, "id" | "number" | "title"> & Partial<Pick<TaskSummary, "numberPrefix">>>;
  /** How many of the picked cards don't go, as they can't move by themselves. */
  skipped: number;
  /** Runs once they have moved (the pick is cleared). */
  onMoved?: () => void;
}

/** True while any of the app's dialogs is open (what the `dialogOpen` shortcut condition means). */
export function anyDialogOpen(state: DialogsState): boolean {
  return (
    state.viewDialog !== null ||
    state.releaseNotes !== null ||
    state.t3Launch !== null ||
    state.planPicker !== null ||
    state.mergePr !== null ||
    state.sessionWarning !== null ||
    state.closeTaskAs !== null ||
    state.closeEpic !== null ||
    state.deleteTask !== null ||
    state.moveTasks !== null ||
    state.imagePreview !== null ||
    state.startTasks ||
    state.approvedTasks !== null ||
    state.commandAsk !== null
  );
}

export const useDialogs = create<DialogsState>()((set) => ({
  viewDialog: null,
  releaseNotes: null,
  t3Launch: null,
  sessionLaunch: null,
  planPicker: null,
  mergePr: null,
  sessionWarning: null,
  closeTaskAs: null,
  closeEpic: null,
  deleteTask: null,
  moveTasks: null,
  imagePreview: null,
  startTasks: false,
  approvedTasks: null,
  commandAsk: null,
  openViewDialog: (viewDialog) => set({ viewDialog }),
  closeViewDialog: () => set({ viewDialog: null }),
  openReleaseNotes: (releaseNotes) => set({ releaseNotes }),
  closeReleaseNotes: () => set({ releaseNotes: null }),
  openT3Launch: (taskId, fixLinkId, preset) =>
    set({ t3Launch: { kind: "task", taskId, ...(fixLinkId ? { fixLinkId } : {}), ...(preset ? { preset } : {}) } }),
  openPlanPicker: (projectId, start) => set({ planPicker: { projectId, start } }),
  closePlanPicker: () => set({ planPicker: null }),
  closeT3Launch: () => set({ t3Launch: null }),
  openSessionLaunch: (taskId, harness, fixLinkId, preset) =>
    set({
      sessionLaunch: { taskId, harness, ...(fixLinkId ? { fixLinkId } : {}), ...(preset ? { preset } : {}) },
    }),
  closeSessionLaunch: () => set({ sessionLaunch: null }),
  openMergePr: (taskId, linkId) => set({ mergePr: { taskId, linkId } }),
  closeMergePr: () => set({ mergePr: null }),
  openSessionWarning: (sessionWarning) => set({ sessionWarning }),
  closeSessionWarning: () => set({ sessionWarning: null }),
  openCloseTaskAs: (tasks, resolution) => set({ closeTaskAs: { tasks, resolution } }),
  closeCloseTaskAs: () => set({ closeTaskAs: null }),
  openCloseEpic: (closeEpic) => set({ closeEpic }),
  closeCloseEpic: () => set({ closeEpic: null }),
  openDeleteTask: (tasks, onDeleted) => set({ deleteTask: { tasks, ...(onDeleted ? { onDeleted } : {}) } }),
  closeDeleteTask: () => set({ deleteTask: null }),
  openMoveTasks: (moveTasks) => set({ moveTasks }),
  closeMoveTasks: () => set({ moveTasks: null }),
  openImagePreview: (imagePreview) => set({ imagePreview }),
  closeImagePreview: () => set({ imagePreview: null }),
  openStartTasks: () => set({ startTasks: true }),
  closeStartTasks: () => set({ startTasks: false }),
  openApprovedTasks: (approvedTasks) => set({ approvedTasks }),
  closeApprovedTasks: () => set({ approvedTasks: null }),
  openCommandAsk: (commandAsk) => set({ commandAsk }),
  closeCommandAsk: () => set({ commandAsk: null }),
}));

/** What the settings window's sidebar, header and page share. Not persisted. */
interface SettingsNavState {
  /** Whether the search is spread over the page, on a window too narrow to keep the sidebar beside it. */
  searchOpen: boolean;
  /**
   * A section or row to bring into view once it renders. `nonce` repeats a scroll to the same target; `at` lets a
   * request nobody could fulfil expire rather than fire on some later page. `highlight` flashes the element once
   * it is in view (a pick from settings search).
   */
  scrollTarget: { id: string; nonce: number; at: number; highlight: boolean } | null;
  /** The board's search when Settings opened, so Back returns to the same view. */
  boardReturn: BoardSearch;
  setSearchOpen: (open: boolean) => void;
  requestScroll: (id: string, highlight?: boolean) => void;
  setBoardReturn: (search: BoardSearch) => void;
}

export const useSettingsNav = create<SettingsNavState>()((set) => ({
  searchOpen: false,
  scrollTarget: null,
  boardReturn: {},
  setSearchOpen: (searchOpen) => set({ searchOpen }),
  requestScroll: (id, highlight = false) =>
    set((s) => ({ scrollTarget: { id, nonce: (s.scrollTarget?.nonce ?? 0) + 1, at: Date.now(), highlight } })),
  setBoardReturn: (boardReturn) => set({ boardReturn }),
}));

/** The merge method last picked per repo (`host/owner/repo`), offered first next time. */
interface MergeMethodState {
  lastByRepo: Record<string, MergeMethod>;
  remember: (repoKey: string, method: MergeMethod) => void;
}

export const useMergeMethods = create<MergeMethodState>()(
  persist(
    (set) => ({
      lastByRepo: {},
      remember: (repoKey, method) => set((s) => ({ lastByRepo: { ...s.lastByRepo, [repoKey]: method } })),
    }),
    { name: storageKey("merge-methods") },
  ),
);

/**
 * The permissions last picked per CLI in a session launch dialog, offered first next time. Read through
 * `rememberedPermissions`, which falls back to the CLI's own settings for anything unknown.
 */
interface SessionPermissionsState {
  byHarness: Partial<Record<AgentHarness, SessionPermissions>>;
  remember: (harness: AgentHarness, permissions: SessionPermissions) => void;
}

export const useSessionPermissions = create<SessionPermissionsState>()(
  persist(
    (set) => ({
      byHarness: {},
      remember: (harness, permissions) => set((s) => ({ byHarness: { ...s.byHarness, [harness]: permissions } })),
    }),
    { name: storageKey("session-permissions") },
  ),
);

/** The kind of planning last used on this device. Read through `rememberedPlanDepth`, as it may be a later version's. */
interface PlanDepthState {
  last: PlanDepth | null;
  remember: (depth: PlanDepth) => void;
}

export const usePlanDepth = create<PlanDepthState>()(
  persist((set) => ({ last: null, remember: (last) => set({ last }) }), { name: storageKey("plan-depth") }),
);

/** Signals the detail panel to focus the plan editor (e.g. after a PLAN_REQUIRED drop). */
interface PanelState {
  planEditorRequest: number;
  requestPlanEditor: () => void;
}

export const usePanel = create<PanelState>()((set) => ({
  planEditorRequest: 0,
  requestPlanEditor: () => set((s) => ({ planEditorRequest: s.planEditorRequest + 1 })),
}));

/** How the Cortex page shows its machines, per device. */
export type CortexPageMode = "map" | "list";

interface CortexPageState {
  mode: CortexPageMode;
  setMode: (mode: CortexPageMode) => void;
}

export const useCortexPage = create<CortexPageState>()(
  persist(
    (set) => ({
      mode: "map",
      setMode: (mode) => set({ mode }),
    }),
    {
      name: storageKey("cortex-page"),
      merge: (persisted, current) => ({
        ...current,
        mode: (persisted as Partial<CortexPageState> | undefined)?.mode === "list" ? "list" : "map",
      }),
      partialize: ({ mode }) => ({ mode }),
    },
  ),
);

/** The view and the list's look, per device and the same for every board (see list.logic). */
interface ListViewState extends SavedListView {
  /** The tab a computer's list is on. Not persisted: the list opens on every status. */
  tab: ListTab;
  /** The status a phone's list is on. Not persisted: it opens on what is being worked on. */
  page: TaskStatus;
  setView: (view: TasksView) => void;
  /** `narrowed`: whether a search or filters leave tasks out, which changes what is folded by default. */
  setFolded: (status: TaskStatus, folded: boolean, narrowed: boolean) => void;
  setCompact: (compact: boolean) => void;
  /** Null goes back to the board's order. */
  setSort: (sort: ListSort | null) => void;
  setTab: (tab: ListTab) => void;
  setPage: (page: TaskStatus) => void;
}

/** The sidebar's size on this device: full, the rail or hidden. Its full width is kept by the sidebar itself. */
export const useSidebarSizing = create<SidebarSizing>()(
  persist(() => DEFAULT_SIDEBAR_SIZING, {
    name: storageKey("sidebar"),
    merge: (persisted) => readSidebarSizing(persisted),
  }),
);

export const useListView = create<ListViewState>()(
  persist(
    (set) => ({
      view: null,
      folded: {},
      compact: false,
      sort: null,
      tab: "all",
      page: "in_progress",
      setView: (view) => set({ view }),
      setFolded: (status, value, narrowed) => set((s) => ({ folded: withFolded(s.folded, status, value, narrowed) })),
      setCompact: (compact) => set({ compact }),
      setSort: (sort) => set({ sort }),
      setTab: (tab) => set({ tab }),
      setPage: (page) => set((s) => (s.page === page ? s : { page })),
    }),
    {
      name: storageKey("list-view"),
      merge: (persisted, current) => ({ ...current, ...readListView(persisted) }),
      partialize: ({ view, folded, compact, sort }) => ({ view, folded, compact, sort }),
    },
  ),
);

/** Whether Needs you on the Automations page is unfolded, kept as it was left. */
interface NeedsYouFoldState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useNeedsYouFold = create<NeedsYouFoldState>()(
  persist(
    (set) => ({
      open: false,
      setOpen: (open) => set({ open }),
    }),
    {
      name: storageKey("needs-you"),
      merge: (persisted, current) => ({
        ...current,
        open: (persisted as Partial<NeedsYouFoldState> | undefined)?.open === true,
      }),
      partialize: ({ open }) => ({ open }),
    },
  ),
);

/** What a task card shows and where, on every board: Settings › Appearance › Task card. */
interface CardLayoutState {
  layout: CardLayout;
  setLayout: (layout: CardLayout) => void;
}

export const useCardLayout = create<CardLayoutState>()(
  persist(
    (set) => ({
      layout: DEFAULT_CARD_LAYOUT,
      setLayout: (layout) => set({ layout }),
    }),
    {
      name: storageKey("card-layout"),
      merge: (persisted, current) => ({
        ...current,
        layout: normalizeCardLayout((persisted as Partial<CardLayoutState> | undefined)?.layout),
      }),
      // The standard card isn't saved, so a later version's reaches whoever hasn't changed theirs.
      partialize: ({ layout }) => ({ layout: sameCardLayout(layout, DEFAULT_CARD_LAYOUT) ? null : layout }),
    },
  ),
);
