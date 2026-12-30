// View-stack command palette, modelled on T3 Code's CommandPalette (MIT) — see NOTICE.
import {
  taskLabel,
  TASK_STATUSES,
  type CheckChoice,
  type MovedAwayNow,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowRightLeftIcon,
  BookmarkIcon,
  BookMarkedIcon,
  CheckIcon,
  CornerLeftUpIcon,
  FolderIcon,
  FolderOpenIcon,
  FilterXIcon,
  FolderPlusIcon,
  GitBranchIcon,
  GroupIcon,
  ImportIcon,
  InboxIcon,
  LayersIcon,
  LightbulbIcon,
  ListTodoIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  ListChecksIcon,
  SunMoonIcon,
  BarChart3Icon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useMemo, useState } from "react";
import { AttachmentThumbs } from "~/components/attachments/AttachmentThumbs";
import { MarkdownInput, type MarkdownKey, useMarkdownInput } from "~/components/editor/MarkdownInput";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { NewTaskCheck } from "~/components/task/CheckWithMe";
import { Button } from "~/components/ui/button";
import { CommandDialog, CommandDialogPopup, CommandFooter } from "~/components/ui/command";
import { Kbd, KbdGroup } from "~/components/ui/kbd";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useTheme } from "~/hooks/useTheme";
import { desktopBridge } from "~/lib/desktopBridge";
import { ApiError } from "~/lib/api";
import { useCreateTask } from "~/state/mutations";
import { useArchivedTasks, useBoard, useMovedTasks, useSettings } from "~/state/queries";
import { type PaletteIntent, useDialogs, usePalette, usePanel } from "~/state/ui";
import {
  DESKTOP_ONLY_SECTIONS,
  FIRST_SETTINGS_PAGE,
  isTargetShown,
  settingsPaletteEntries,
} from "~/components/settings/shell/settingsNav.logic";
import { useResumeGuide, useSetup } from "~/components/setup/useSetupGuide";
import { useSettingsSetup } from "~/components/settings/shell/useSettingsSetup";
import { useShortcutLabel } from "~/components/layout/useKeybindings";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { useOpenStats } from "~/components/stats/useOpenStats";
import {
  boardSearchFrom,
  useApplyFilterParams,
  useBoardFilterParams,
  useAppliedProjectFilter,
  useProjectFilter,
  useOpenTask,
  useResetFilters,
  useSelectedTaskId,
} from "~/components/board/boardNavigation";
import { isEmptyView, readFilters } from "~/components/board/boardFilters.logic";
import { filterCount } from "~/components/filter/filterTerms.logic";
import { activeView, canAddView } from "~/components/views/views.logic";
import { canMoveTasks, movesToBoard } from "~/components/task/moveTasks.logic";
import { useBoards } from "~/state/boards";
import { useReadOnly } from "~/state/connection";
import { useSavedViews } from "~/state/views";
import { PaletteContent } from "./PaletteContent";
import {
  enabledItemValues,
  ITEM_ICON_CLASS,
  type PaletteGroup,
  type PaletteItem,
  PaletteResults,
} from "./PaletteResults";
import {
  asksWhenToCheck,
  filterItems,
  issueImportRow,
  normalizeDescription,
  queryForEntry,
  queryForParent,
  startsBrowseFromRoot,
  movedTaskRow,
  newTaskCheckFlags,
  newTaskNote,
  taskSearchTerms,
} from "./palette.logic";
import { MachinePicker } from "~/components/machines/MachinePicker";
import {
  addedFolderToast,
  addProjectSources,
  type AddProjectSourceKind,
  folderRepositoryNote,
  projectFromGitHub,
  projectFromGitUrl,
  projectFromName,
} from "./addProject.logic";
import { useAddProject, useCanBrowseFolders, useFolderBrowse } from "./useFolderBrowse";
import { useNewGeneralTask } from "./useNewGeneralTask";

type AddByKind = Exclude<AddProjectSourceKind, "local-folder">;

const SOURCE_ICONS: Record<AddProjectSourceKind, typeof PlusIcon> = {
  "new-name": PlusIcon,
  "local-folder": FolderOpenIcon,
  "git-url": GitBranchIcon,
  "github-repo": BookMarkedIcon,
};

/** Where the new task lands: Backlog with just a title, Planned via the plan editor, or a new epic. */
type TaskFlow = "backlog" | "planned" | "epic";

type PaletteView =
  | { kind: "root" }
  | { kind: "browse"; initialQuery: string }
  /** Add project's Sources: a name, a local folder, a Git URL or a GitHub repository. */
  | { kind: "sources" }
  /** The form of one Source that takes typed text; the local folder is `browse`. */
  | { kind: "add-by"; source: AddByKind }
  | { kind: "pick-project"; flow: TaskFlow }
  /** `epicId` puts the new task in that epic. */
  | { kind: "title"; flow: TaskFlow; projectId: string; epicId?: string }
  | { kind: "go-to-task" }
  | { kind: "go-to-project" };

function initialStack(intent: PaletteIntent): PaletteView[] {
  const root: PaletteView = { kind: "root" };
  switch (intent.kind) {
    case "root":
      return [root];
    case "add-project":
      return [root, { kind: "sources" }];
    case "go-to-task":
      return [root, { kind: "go-to-task" }];
    case "new-task":
    case "new-planned-task":
    case "new-epic": {
      const flow: TaskFlow = intent.kind === "new-task" ? "backlog" : intent.kind === "new-epic" ? "epic" : "planned";
      const epicId = intent.kind === "new-epic" ? undefined : intent.epicId;
      return intent.projectId
        ? [root, { kind: "title", flow, projectId: intent.projectId, epicId }]
        : [root, { kind: "pick-project", flow }];
    }
  }
}

function initialQueryFor(view: PaletteView): string {
  return view.kind === "browse" ? view.initialQuery : "";
}

/** What each Add project form says: Aboard registers the address and clones nothing, so the project is found by it. */
const ADD_BY_FORMS: Record<AddByKind, { title: string; placeholder: string; hint: string; ready: string }> = {
  "new-name": {
    title: "New project",
    placeholder: "Project name",
    hint: "A project with no folder or repository yet",
    ready: "A project with no folder or repository yet",
  },
  "git-url": {
    title: "Git URL",
    placeholder: "Repository address (e.g. https://gitlab.com/group/app.git)",
    hint: "Any git remote or repository page; nothing is cloned",
    ready: "Agents and machines find the project by this address",
  },
  "github-repo": {
    title: "GitHub repository",
    placeholder: "owner/repo",
    hint: "Saved as github.com/owner/repo; nothing is cloned",
    ready: "Agents and machines find the project by this address",
  },
};

const intentKeys = new WeakMap<PaletteIntent, number>();
let nextIntentKey = 0;
/** A fresh key per openPalette() call, so each open starts from its intent. */
function intentKey(intent: PaletteIntent): number {
  let key = intentKeys.get(intent);
  if (key === undefined) {
    key = nextIntentKey++;
    intentKeys.set(intent, key);
  }
  return key;
}

const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform);
const MOD_LABEL = isMac ? "⌘" : "Ctrl";

function isPrimaryModifier(event: Pick<KeyboardEvent<HTMLElement>, "ctrlKey" | "metaKey">): boolean {
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

function isComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

/** Stops Base UI from also handling the key (e.g. clicking the highlighted row on Enter). */
function claimKey(event: KeyboardEvent<HTMLElement>): void {
  (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
  event.preventDefault();
  event.stopPropagation();
}

const STATUS_LABEL = new Map(TASK_STATUSES.map((s) => [s.value, s.label]));

/** Global command palette (Ctrl/Cmd+K), driven by usePalette(). Mounted once at the root. */
export function CommandPalette() {
  const open = usePalette((s) => s.open);
  const intent = usePalette((s) => s.intent);
  const closePalette = usePalette((s) => s.closePalette);

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closePalette();
      }}
    >
      <CommandDialogPopup aria-label="Command palette" className="overflow-hidden" data-command-palette="true">
        {open ? <PaletteBody key={intentKey(intent)} intent={intent} /> : null}
      </CommandDialogPopup>
    </CommandDialog>
  );
}

function InputAction(props: {
  label: string;
  shortcut: string;
  /** Leaves the key off on a phone, which has no keyboard. */
  hideKeyOnPhone?: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="outline"
            size="xs"
            tabIndex={-1}
            className="absolute inset-e-2.5 top-1/2 -translate-y-1/2"
            aria-label={`${props.label} (${props.shortcut})`}
            disabled={props.disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={props.onClick}
          />
        }
      >
        <span>{props.label}</span>
        <KbdGroup className={cn("pointer-events-none -me-0.5", props.hideKeyOnPhone && "max-sm:hidden")}>
          <Kbd>{props.shortcut}</Kbd>
        </KbdGroup>
      </TooltipTrigger>
      <TooltipPopup side="top">
        {props.label} ({props.shortcut})
      </TooltipPopup>
    </Tooltip>
  );
}

/** A non-interactive context row above the results, e.g. the project a new task goes to. */
function ContextRow(props: { icon: ReactNode; title: ReactNode; description?: ReactNode }) {
  return (
    <div className="p-2">
      <div className="flex min-h-8 items-center gap-2 rounded-sm px-2 py-1.5">
        {props.icon}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-foreground text-sm">{props.title}</span>
          {props.description ? (
            <span className="truncate text-muted-foreground/85 text-xs">{props.description}</span>
          ) : null}
        </span>
      </div>
    </div>
  );
}

function projectIcon(project: Pick<Project, "title" | "icon">) {
  return <ProjectFavicon title={project.title} icon={project.icon} className="size-4" />;
}

function PaletteBody({ intent }: { intent: PaletteIntent }) {
  const navigate = useNavigate();
  const openTaskAndReveal = useOpenTask();
  const closePalette = usePalette((s) => s.closePalette);
  const lastProjectId = usePalette((s) => s.lastProjectId);
  const setLastProjectId = usePalette((s) => s.setLastProjectId);
  const openSettingsPage = useOpenSettings();
  const settingsSetup = useSettingsSetup();
  const setupGuide = useSetup();
  const resumeGuide = useResumeGuide();
  const openStats = useOpenStats();
  const newTaskShortcut = useShortcutLabel("idea.new");
  const settingsShortcut = useShortcutLabel("settings.open");
  const ticketSystems = useSettings().data?.ticketSystems;
  const { resolvedTheme, setTheme } = useTheme();
  const savedViews = useSavedViews();
  const filterParams = useBoardFilterParams();
  const scopeIds = useProjectFilter();
  const appliedScopeIds = useAppliedProjectFilter();
  const applyFilterParams = useApplyFilterParams();
  const resetFilters = useResetFilters();

  const board = useBoard();
  const projects = useMemo(
    () =>
      (board.data?.projects ?? [])
        .filter((p) => p.archivedAt === null)
        .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0)),
    [board.data?.projects],
  );
  const projectById = useMemo(
    () => new Map((board.data?.projects ?? []).map((p) => [p.id, p])),
    [board.data?.projects],
  );
  const tasks = useMemo(
    () =>
      (board.data?.tasks ?? [])
        .filter((t) => t.archivedAt === null)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [board.data?.tasks],
  );

  const openTaskId = useSelectedTaskId();
  const boards = useBoards().data;
  // The open task, when it can go to another board: the only task a command here could mean.
  const readOnly = useReadOnly();
  const movable =
    !readOnly && canMoveTasks(boards) ? tasks.find((t) => t.id === openTaskId && movesToBoard(t)) : undefined;

  const [stack, setStack] = useState<PaletteView[]>(() => initialStack(intent));
  const view = stack.at(-1) ?? { kind: "root" };
  const [query, setQuery] = useState(() => initialQueryFor(view));
  const [description, setDescription] = useState("");
  const [inDescription, setInDescription] = useState(false);
  // An image pasted here has no task yet; creating the task claims the ones its description refers to.
  const descriptionInput = useMarkdownInput({ taskId: null, value: description, onChange: setDescription });
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  // A manual task is a to-do for a person: it needs no plan, so the planned flow skips the plan editor.
  const [manual, setManual] = useState(false);
  const manualId = useId();
  const manualNoteId = useId();
  // When the next task checks with the user; null until they pick. Each task is asked for anew.
  const [check, setCheck] = useState<CheckChoice | null>(null);

  const addProject = useAddProject();
  const newGeneralTask = useNewGeneralTask();
  const createTask = useCreateTask();
  // A typed path is a folder on one of the board's machines, which lists it: Cortex has no folders of its own.
  const [browseMachine, setBrowseMachine] = useState<string | null>(null);
  const browse = useFolderBrowse(query, browseMachine, view.kind === "browse");
  // Only a browser on the board's own computer offers its folders; a remote board adds projects by address or name.
  const canBrowse = useCanBrowseFolders();
  // The board snapshot leaves archived tasks out; Go to task lists them in their own group.
  const archivedTasks = useArchivedTasks(view.kind === "go-to-task").data;
  const movedTasks = useMovedTasks(view.kind === "go-to-task" || view.kind === "root").data;

  // ── Navigation ─────────────────────────────────────────────────────────

  function pushView(next: PaletteView): void {
    setStack((current) => [...current, next]);
    setQuery(initialQueryFor(next));
    setDescription("");
    setCheck(null);
    setHighlighted(null);
  }

  function popView(): void {
    if (stack.length <= 1) return;
    setStack((current) => current.slice(0, -1));
    setQuery("");
    setDescription("");
    setCheck(null);
    setHighlighted(null);
  }

  /** Replaces the query and remounts the input so Base UI drops its highlight. */
  function replaceQuery(next: string): void {
    setQuery(next);
    setHighlighted(null);
    setGeneration((g) => g + 1);
  }

  function handleQueryChange(next: string): void {
    if (view.kind === "root" && startsBrowseFromRoot(next, canBrowse)) {
      pushView({ kind: "browse", initialQuery: next });
      return;
    }
    setQuery(next);
    if (next === "" && view.kind === "browse") popView();
  }

  function openSettings(target?: string): void {
    closePalette();
    openSettingsPage(target);
  }

  function openTask(taskId: string): void {
    void openTaskAndReveal(taskId);
  }

  function openProject(projectId: string): void {
    // The in-progress filter looks across every project, so jumping to one ends it.
    void navigate({
      to: "/",
      search: (prev) => ({ ...boardSearchFrom(prev), project: projectId, inprogress: undefined }),
    });
  }

  // ── Actions ────────────────────────────────────────────────────────────

  function submitFolder(): void {
    if (!browse.resolved.ok || !browseMachine || addProject.isPending) return;
    addProject.mutate(
      // A project of the folder on that machine (docs/features/cortex.md#projects-by-machine-and-folder).
      { onMachine: { machineId: browseMachine, folder: browse.resolved.path } },
      {
        onSuccess: (project) => {
          toastManager.add(addedFolderToast(project));
          closePalette();
          if (project.outcome === "existing") openProject(project.id);
        },
        onError: (error) => {
          // Only an active project can conflict now; archived ones are restored instead.
          if (error instanceof ApiError && error.code === "CONFLICT") {
            toastManager.add({ type: "info", title: "Already on the board", description: error.message });
            closePalette();
            return;
          }
          toastManager.add({ type: "error", title: "Couldn't add project", description: error.message });
        },
      },
    );
  }

  /** What the open Add project form would add, or why it can't yet. */
  function addByInput(
    source: AddByKind,
  ): { ok: true; input: { title: string } | { repository: string } } | { ok: false; reason: string } {
    switch (source) {
      case "new-name": {
        const input = projectFromName(query);
        return input ? { ok: true, input } : { ok: false, reason: "Type a name" };
      }
      case "git-url":
        return projectFromGitUrl(query);
      case "github-repo":
        return projectFromGitHub(query);
    }
  }

  function submitAddBy(): void {
    if (view.kind !== "add-by" || addProject.isPending) return;
    const result = addByInput(view.source);
    if (!result.ok) return;
    addProject.mutate(result.input, {
      onSuccess: (project) => {
        toastManager.add({ type: "success", title: "Project added", description: project.title });
        closePalette();
      },
      onError: (error) =>
        toastManager.add({ type: "error", title: "Couldn't add project", description: error.message }),
    });
  }

  function submitTitle(keepOpen: boolean): void {
    if (view.kind !== "title") return;
    const title = query.trim();
    // An image still uploading is a placeholder in the description, and the task would be created with it.
    if (!title || createTask.isPending || descriptionInput.uploading) return;
    const { flow, projectId, epicId } = view;
    const issue = issueImportRow(title, flow, ticketSystems);
    // An import is a task too: the issue fills in its text, not what kind of work it is.
    const asManual = manual && flow !== "epic";
    createTask.mutate(
      {
        projectId,
        ...(issue ? { sourceUrl: issue.sourceUrl } : { title, description: normalizeDescription(description) }),
        ...(flow === "epic" ? { kind: "epic" as const } : {}),
        ...(epicId ? { epicId } : {}),
        ...(asManual ? { manual: true, ...(flow === "planned" ? { status: "planned" as const } : {}) } : {}),
        ...newTaskCheckFlags(check, { flow, manual, issue }),
      },
      {
        onSuccess: (task) => {
          setLastProjectId(projectId);
          if (flow === "planned") {
            closePalette();
            void navigate({ to: "/", search: (prev) => ({ ...boardSearchFrom(prev), task: task.id }) }).then(() =>
              asManual ? undefined : usePanel.getState().requestPlanEditor(),
            );
            return;
          }
          toastManager.add({
            type: "success",
            title: flow === "epic" ? "Epic created" : "Added to Backlog",
            description: `${taskLabel(task)} ${task.title}${issue ? " · fetching details" : ""}`,
            actionProps: { children: "Open", onClick: () => openTask(task.id) },
          });
          if (keepOpen) {
            setDescription("");
            // The box is put up anew without a blur.
            setInDescription(false);
            setCheck(null);
            replaceQuery("");
          } else {
            closePalette();
            // An import's panel shows the details arriving; a typed title has nothing more to show.
            if (issue) openTask(task.id);
          }
        },
      },
    );
  }

  // ── Items ──────────────────────────────────────────────────────────────

  function taskItem(task: TaskSummary): PaletteItem {
    const project = projectById.get(task.projectId);
    return {
      value: `task:${task.id}`,
      title: task.title,
      searchTerms: taskSearchTerms(task, project?.title),
      leading: <span className="shrink-0 font-mono text-muted-foreground text-xs tabular-nums">{taskLabel(task)}</span>,
      description: [project?.title, STATUS_LABEL.get(task.status)].filter(Boolean).join(" · "),
      icon: project ? projectIcon(project) : <ListTodoIcon className={ITEM_ICON_CLASS} />,
      run: () => {
        closePalette();
        openTask(task.id);
      },
    };
  }

  function movedTaskItem(moved: MovedAwayNow): PaletteItem {
    const row = movedTaskRow(moved);
    return {
      value: `moved:${moved.pointer.taskId}`,
      title: row.title,
      searchTerms: row.searchTerms,
      leading: <span className="shrink-0 font-mono text-muted-foreground text-xs tabular-nums">{row.label}</span>,
      description: row.description,
      icon: <ArrowRightLeftIcon className={ITEM_ICON_CLASS} />,
      disabled: row.path === null,
      run: () => {
        closePalette();
        // Another board's page: a page load, as switching boards is.
        if (row.path) window.location.assign(row.path);
      },
    };
  }

  function projectJumpItem(project: Project): PaletteItem {
    return {
      value: `project:${project.id}`,
      title: project.title,
      searchTerms: [project.workspaceRoot ?? ""],
      description: project.workspaceRoot ?? undefined,
      icon: projectIcon(project),
      run: () => {
        closePalette();
        openProject(project.id);
      },
    };
  }

  function buildGroups(): PaletteGroup[] {
    switch (view.kind) {
      case "root": {
        const actions: PaletteItem[] = [
          {
            value: "action:new-task",
            title: "New task…",
            shortcut: newTaskShortcut ?? undefined,
            searchTerms: ["create", "capture", "add", "backlog", "idea", "todo"],
            icon: <LightbulbIcon className={ITEM_ICON_CLASS} />,
            submenu: true,
            run: () => pushView({ kind: "pick-project", flow: "backlog" }),
          },
          {
            value: "action:new-general-task",
            title: "New general task",
            searchTerms: ["create", "add", "general", "inbox", "no project", "idea", "todo"],
            icon: <InboxIcon className={ITEM_ICON_CLASS} />,
            run: newGeneralTask,
          },
          {
            value: "action:new-planned-task",
            title: "New task with plan…",
            searchTerms: ["create", "plan", "add"],
            icon: <ListTodoIcon className={ITEM_ICON_CLASS} />,
            submenu: true,
            run: () => pushView({ kind: "pick-project", flow: "planned" }),
          },
          {
            value: "action:new-epic",
            title: "New epic…",
            searchTerms: ["create", "epic", "feature", "group"],
            icon: <GroupIcon className={ITEM_ICON_CLASS} />,
            submenu: true,
            run: () => pushView({ kind: "pick-project", flow: "epic" }),
          },
          {
            value: "action:add-project",
            title: "Add project…",
            searchTerms: ["new", "repository", "create", "folder", "local", "git", "github", "url"],
            icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
            submenu: true,
            run: () => pushView({ kind: "sources" }),
          },
          {
            value: "action:go-to-task",
            title: "Go to task…",
            searchTerms: ["open", "find", "search", "jump"],
            icon: <SearchIcon className={ITEM_ICON_CLASS} />,
            submenu: true,
            run: () => pushView({ kind: "go-to-task" }),
          },
          {
            value: "action:go-to-project",
            title: "Go to project…",
            searchTerms: ["filter", "jump", "lane"],
            icon: <LayersIcon className={ITEM_ICON_CLASS} />,
            submenu: true,
            run: () => pushView({ kind: "go-to-project" }),
          },
          ...(movable
            ? [
                {
                  value: "action:move-task-to-board",
                  title: `Move ${taskLabel(movable)} to another board…`,
                  searchTerms: ["move", "board", "open task", movable.title],
                  icon: <ArrowRightLeftIcon className={ITEM_ICON_CLASS} />,
                  run: () => {
                    closePalette();
                    useDialogs.getState().openMoveTasks({ tasks: [movable], skipped: 0 });
                  },
                } satisfies PaletteItem,
              ]
            : []),
          ...(filterCount(readFilters(filterParams)) > 0
            ? [
                {
                  value: "action:reset-filters",
                  title: "Reset filters",
                  searchTerms: ["clear", "filter", "view", "all"],
                  icon: <FilterXIcon className={ITEM_ICON_CLASS} />,
                  run: () => {
                    closePalette();
                    void resetFilters();
                  },
                } satisfies PaletteItem,
              ]
            : []),
          ...(!isEmptyView(filterParams) && canAddView(savedViews)
            ? [
                {
                  value: "action:save-view",
                  title: "Save view…",
                  searchTerms: ["filters", "bookmark", "current", "name"],
                  icon: <BookmarkIcon className={ITEM_ICON_CLASS} />,
                  run: () => {
                    closePalette();
                    useDialogs.getState().openViewDialog({ kind: "save" });
                  },
                } satisfies PaletteItem,
              ]
            : []),
          {
            value: "action:open-stats",
            title: "Open stats",
            searchTerms: ["stats", "charts", "trends", "weekly", "throughput", "cycle time", "metrics"],
            icon: <BarChart3Icon className={ITEM_ICON_CLASS} />,
            run: () => {
              closePalette();
              void openStats();
            },
          },
          ...(setupGuide
            ? [
                {
                  value: "action:setup-guide",
                  title: "Open the setup guide",
                  searchTerms: [
                    "setup",
                    "set up",
                    "get started",
                    "onboarding",
                    "first steps",
                    "wizard",
                    "connect",
                    "agents",
                    "github",
                  ],
                  icon: <ListChecksIcon className={ITEM_ICON_CLASS} />,
                  run: () => {
                    closePalette();
                    void resumeGuide(setupGuide);
                  },
                } satisfies PaletteItem,
              ]
            : []),
          {
            value: "action:toggle-theme",
            title: "Toggle theme",
            searchTerms: ["dark", "light", "appearance", "mode"],
            icon: <SunMoonIcon className={ITEM_ICON_CLASS} />,
            run: () => {
              closePalette();
              setTheme(resolvedTheme === "dark" ? "light" : "dark");
            },
          },
          // Sections only once the user types, so the list without a query stays short.
          ...settingsPaletteEntries()
            .filter((entry) => isTargetShown(entry.page, entry.isPage, settingsSetup) && (entry.isPage || query.trim()))
            // The guide has an action of its own.
            .filter((entry) => entry.target !== "board.setup")
            .filter((entry) => desktopBridge() || !DESKTOP_ONLY_SECTIONS.has(entry.target))
            .map((entry): PaletteItem => ({
              value: `settings:${entry.target}`,
              title: entry.title,
              searchTerms: entry.searchTerms,
              icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
              // The shortcut opens Settings at its first page.
              shortcut: entry.target === FIRST_SETTINGS_PAGE ? (settingsShortcut ?? undefined) : undefined,
              run: () => openSettings(entry.target),
            })),
        ];
        const groups: PaletteGroup[] = [{ value: "actions", label: "Actions", items: filterItems(actions, query) }];
        const current = activeView(savedViews, filterParams);
        const viewItems = savedViews.map((saved): PaletteItem => ({
          value: `view:${saved.id}`,
          title: saved.name,
          searchTerms: ["view", "saved", "filters"],
          icon: <BookmarkIcon className={ITEM_ICON_CLASS} />,
          ...(saved.id === current?.id
            ? { trailing: <CheckIcon className="ms-auto size-4 shrink-0 text-primary" /> }
            : {}),
          run: () => {
            closePalette();
            void applyFilterParams(saved.filters);
          },
        }));
        if (viewItems.length > 0) groups.push({ value: "views", label: "Views", items: filterItems(viewItems, query) });
        if (query.trim()) {
          groups.push({ value: "tasks", label: "Tasks", items: filterItems(tasks.map(taskItem), query).slice(0, 8) });
          const moved = filterItems((movedTasks ?? []).map(movedTaskItem), query).slice(0, 4);
          if (moved.length > 0) groups.push({ value: "moved-tasks", label: "Moved to another board", items: moved });
          groups.push({
            value: "projects",
            label: "Projects",
            items: filterItems(projects.map(projectJumpItem), query).slice(0, 6),
          });
        }
        return groups;
      }
      case "browse": {
        const listing = browse.listing;
        if (!listing) return [];
        const items: PaletteItem[] = [];
        if (listing.parentPath !== null && browse.leaf === "") {
          const parentPath = listing.parentPath;
          items.push({
            value: "browse:up",
            title: "..",
            searchTerms: [],
            icon: <CornerLeftUpIcon className={ITEM_ICON_CLASS} />,
            run: () => replaceQuery(queryForParent(parentPath)),
          });
        }
        for (const entry of browse.entries) {
          items.push({
            value: `browse:${entry.fullPath}`,
            title: entry.name,
            searchTerms: [],
            icon: <FolderIcon className={ITEM_ICON_CLASS} />,
            run: () => replaceQuery(queryForEntry(query, entry, listing.path)),
          });
        }
        return [{ value: "directories", label: "Directories", items }];
      }
      case "pick-project": {
        // With one project ticked it is the default; with several, they all come first.
        const ticked = projects.filter((p) => appliedScopeIds.includes(p.id));
        const preferredId =
          ticked.length > 0 ? null : lastProjectId && projectById.has(lastProjectId) ? lastProjectId : null;
        const ordered =
          ticked.length > 0
            ? [...ticked, ...projects.filter((p) => !appliedScopeIds.includes(p.id))]
            : preferredId
              ? [...projects.filter((p) => p.id === preferredId), ...projects.filter((p) => p.id !== preferredId)]
              : projects;
        const flow = view.flow;
        const items = ordered.map((project): PaletteItem => ({
          value: `pick:${project.id}`,
          title: project.title,
          description: appliedScopeIds.includes(project.id)
            ? "Current filter"
            : project.id === preferredId
              ? "Last used"
              : (project.workspaceRoot ?? undefined),
          searchTerms: [project.workspaceRoot ?? ""],
          icon: projectIcon(project),
          submenu: true,
          run: () => pushView({ kind: "title", flow, projectId: project.id }),
        }));
        return [
          {
            value: "projects",
            label: flow === "backlog" ? "New task in…" : flow === "epic" ? "New epic in…" : "New task with plan in…",
            items: filterItems(items, query),
          },
        ];
      }
      case "go-to-task": {
        const limit = (items: PaletteItem[]) => (query.trim() ? items : items.slice(0, 50));
        const groups = [{ value: "tasks", label: "Tasks", items: limit(filterItems(tasks.map(taskItem), query)) }];
        const archived = limit(filterItems((archivedTasks ?? []).map(taskItem), query));
        if (archived.length > 0) groups.push({ value: "archived-tasks", label: "Archived tasks", items: archived });
        // Only when asked for: they are this board's no more.
        const moved = query.trim() ? filterItems((movedTasks ?? []).map(movedTaskItem), query) : [];
        if (moved.length > 0) groups.push({ value: "moved-tasks", label: "Moved to another board", items: moved });
        return groups;
      }
      case "go-to-project": {
        const items: PaletteItem[] = [];
        if (scopeIds.length > 0) {
          items.push({
            value: "project:all",
            title: "All projects",
            searchTerms: ["clear", "filter", "everything"],
            icon: <LayersIcon className={ITEM_ICON_CLASS} />,
            run: () => {
              closePalette();
              void navigate({ to: "/", search: (prev) => ({ ...boardSearchFrom(prev), project: undefined }) });
            },
          });
        }
        items.push(...projects.map(projectJumpItem));
        return [{ value: "projects", label: "Projects", items: filterItems(items, query) }];
      }
      case "sources": {
        const items = addProjectSources(canBrowse).map((source): PaletteItem => {
          const Icon = SOURCE_ICONS[source.kind];
          const kind = source.kind;
          return {
            value: `source:${kind}`,
            title: source.title,
            description: source.description,
            searchTerms: source.searchTerms,
            icon: <Icon className={ITEM_ICON_CLASS} />,
            submenu: true,
            run: () =>
              kind === "local-folder"
                ? pushView({ kind: "browse", initialQuery: "~/" })
                : pushView({ kind: "add-by", source: kind }),
          };
        });
        return [{ value: "sources", label: "Sources", items: filterItems(items, query) }];
      }
      case "title":
      case "add-by":
        return [];
    }
  }

  const groups = buildGroups();
  const itemValues = enabledItemValues(groups);
  const isSubmenu = stack.length > 1;
  const hasHighlightedFolder = view.kind === "browse" && highlighted !== null && highlighted.startsWith("browse:");
  const titleProject = view.kind === "title" ? projectById.get(view.projectId) : undefined;
  const titleEpic = view.kind === "title" && view.epicId ? tasks.find((t) => t.id === view.epicId) : undefined;
  const importRow = view.kind === "title" ? issueImportRow(query, view.flow, ticketSystems) : null;
  const checkRow =
    view.kind === "title" && asksWhenToCheck({ flow: view.flow, manual, issue: importRow }) ? (
      <NewTaskCheck epic={titleEpic} check={check} onChange={setCheck} />
    ) : null;

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Backspace" && query === "" && isSubmenu) {
      claimKey(event);
      popView();
      return;
    }
    if (event.key !== "Enter" || isComposing(event)) return;
    switch (view.kind) {
      case "title":
        claimKey(event);
        submitTitle(event.shiftKey);
        return;
      case "add-by":
        claimKey(event);
        submitAddBy();
        return;
      case "browse":
        if (!hasHighlightedFolder || isPrimaryModifier(event)) {
          claimKey(event);
          submitFolder();
        }
        return;
      default:
        return;
    }
  }

  /** In the description, Enter is a newline; Mod+Enter submits (Shift adds another task). */
  function handleDescriptionKey(key: MarkdownKey): void {
    if (key.key !== "Enter" || !isPrimaryModifier(key)) return;
    key.claim();
    submitTitle(key.shiftKey);
  }

  // ── View chrome ────────────────────────────────────────────────────────

  let placeholder = "Search commands, tasks, and projects...";
  let footerActionLabel: string | undefined = "Select";
  let inputAccessory: ReactNode = null;
  let inputClassName: string | undefined;
  let footer: ReactNode;
  let footerTrailing: ReactNode = null;
  let preamble: ReactNode = null;
  let emptyStateMessage: ReactNode = "No matching commands.";

  switch (view.kind) {
    case "browse": {
      placeholder = "Enter a folder on the machine (e.g. ~/notes)";
      footerActionLabel = hasHighlightedFolder ? "Select" : undefined;
      const shortcut = hasHighlightedFolder ? `${MOD_LABEL} Enter` : "Enter";
      inputAccessory = (
        <InputAction
          label={addProject.isPending ? "Adding" : "Add"}
          shortcut={shortcut}
          disabled={!browse.resolved.ok || !browseMachine || addProject.isPending}
          onClick={submitFolder}
        />
      );
      inputClassName = hasHighlightedFolder
        ? "*:data-[slot=autocomplete-input]:pe-30!"
        : "*:data-[slot=autocomplete-input]:pe-24!";
      preamble = (
        <>
          <div className="flex items-center gap-2 px-4 pt-3 pb-1 text-xs text-muted-foreground">
            <span className="shrink-0">Folder on</span>
            <MachinePicker value={browseMachine} onChange={setBrowseMachine} label="Machine whose folders to list" />
          </div>
          {browse.error ? (
            <div role="alert" className="px-4 py-3 text-sm text-muted-foreground">
              {browse.error.message}
            </div>
          ) : browse.isPending && !browse.listing && browseMachine ? (
            <div role="status" className="px-4 py-3 text-sm text-muted-foreground">
              Loading folders...
            </div>
          ) : browse.repository ? (
            <div role="status" className="flex items-start gap-2 px-4 pt-1 pb-1.5 text-xs text-muted-foreground">
              <GitBranchIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0">
                <span className="font-mono break-all text-foreground">{browse.repository}</span>
                <span className="block">{folderRepositoryNote(browse.repository, projects)}</span>
              </span>
            </div>
          ) : null}
        </>
      );
      emptyStateMessage =
        browse.error || browse.isPending
          ? undefined
          : browse.resolved.ok
            ? "Press Enter to add this folder as a project."
            : browse.resolved.reason;
      break;
    }
    case "sources":
      placeholder = "Add a project from...";
      emptyStateMessage = "No matching sources.";
      break;
    case "add-by": {
      const form = ADD_BY_FORMS[view.source];
      const result = addByInput(view.source);
      const Icon = SOURCE_ICONS[view.source];
      placeholder = form.placeholder;
      footerActionLabel = "Add";
      inputAccessory = (
        <InputAction
          label={addProject.isPending ? "Adding" : "Add"}
          shortcut="Enter"
          disabled={!result.ok || addProject.isPending}
          onClick={submitAddBy}
        />
      );
      inputClassName = "*:data-[slot=autocomplete-input]:pe-24!";
      preamble = (
        <ContextRow
          icon={<Icon className={ITEM_ICON_CLASS} />}
          title={result.ok ? ("repository" in result.input ? result.input.repository : result.input.title) : form.title}
          // Until it is valid, say what to type; a typed address says what becomes of it.
          description={result.ok ? form.ready : query.trim() ? result.reason : form.hint}
        />
      );
      emptyStateMessage = undefined;
      break;
    }
    case "pick-project":
      placeholder = "Search projects...";
      emptyStateMessage = projects.length === 0 ? "Add a project first." : "No matching projects.";
      break;
    case "title":
      placeholder = view.flow === "epic" ? "Epic title…" : "Task title…";
      // Only the key nobody would guess. Shown for what is made in a row, not on a phone.
      footer =
        view.flow === "backlog" ? (
          <CommandFooter className="max-sm:hidden">
            <KbdGroup>
              <Kbd>{inDescription ? `${MOD_LABEL}+Shift+Enter` : "Shift+Enter"}</Kbd>
              <span>Add another</span>
            </KbdGroup>
          </CommandFooter>
        ) : null;
      inputAccessory = (
        <InputAction
          label={
            importRow ? (createTask.isPending ? "Importing" : "Import") : createTask.isPending ? "Creating" : "Create"
          }
          // In the description, Enter is a new line.
          shortcut={inDescription ? `${MOD_LABEL}+Enter` : "Enter"}
          hideKeyOnPhone
          disabled={!query.trim() || createTask.isPending}
          onClick={() => submitTitle(false)}
        />
      );
      inputClassName = inDescription
        ? "*:data-[slot=autocomplete-input]:pe-32! sm:*:data-[slot=autocomplete-input]:pe-38!"
        : "*:data-[slot=autocomplete-input]:pe-32!";
      preamble = (
        <>
          <ContextRow
            icon={titleProject ? projectIcon(titleProject) : <FolderIcon className={ITEM_ICON_CLASS} />}
            title={titleProject?.title ?? "Unknown project"}
            description={newTaskNote(
              { flow: view.flow, manual },
              titleEpic ? `${taskLabel(titleEpic)} ${titleEpic.title}` : null,
            )}
          />
          {importRow ? (
            <>
              <ContextRow
                icon={<ImportIcon className={ITEM_ICON_CLASS} />}
                title={importRow.title}
                description={importRow.description}
              />
              {checkRow ? <div className="px-4 pb-3">{checkRow}</div> : null}
            </>
          ) : (
            <div className="space-y-2 px-4 pb-3">
              {view.flow !== "epic" ? (
                <div className="px-1 text-xs text-muted-foreground">
                  <label htmlFor={manualId} className="flex w-fit cursor-pointer items-center gap-2">
                    <Switch
                      id={manualId}
                      size="sm"
                      checked={manual}
                      aria-label="Manual task"
                      aria-describedby={manualNoteId}
                      onCheckedChange={(on) => setManual(on)}
                    />
                    Manual task
                  </label>
                  {/* Off, only a screen reader hears it: the switch says what it would do. */}
                  <p id={manualNoteId} className={manual ? "ps-9.5 sm:ps-8.5" : "sr-only"}>
                    For a person. Agents and Sail leave it alone
                  </p>
                </div>
              ) : null}
              <MarkdownInput
                input={descriptionInput.input}
                ariaLabel="Description (optional)"
                placeholder="Description (optional)"
                onKey={handleDescriptionKey}
                onFocus={() => setInDescription(true)}
                onBlur={() => setInDescription(false)}
              />
              {descriptionInput.uploading || descriptionInput.error ? (
                <p
                  role={descriptionInput.error ? "alert" : undefined}
                  className={`px-1 text-2xs ${descriptionInput.error ? "text-destructive-foreground" : "text-muted-foreground"}`}
                >
                  {descriptionInput.uploading ? "Uploading image…" : descriptionInput.error}
                </p>
              ) : null}
              {descriptionInput.mode === "plain" ? <AttachmentThumbs text={description} /> : null}
              {checkRow}
            </div>
          )}
        </>
      );
      emptyStateMessage = undefined;
      break;
    case "go-to-task":
      placeholder = "Search tasks by #number or title...";
      emptyStateMessage = tasks.length === 0 ? "No tasks yet." : "No matching tasks.";
      break;
    case "go-to-project":
      placeholder = "Search projects...";
      emptyStateMessage = "No matching projects.";
      break;
    case "root":
      break;
  }

  const startAddon = isSubmenu ? (
    <button type="button" className="flex cursor-pointer items-center" aria-label="Back" onClick={popView}>
      <ArrowLeftIcon />
    </button>
  ) : undefined;
  const autoHighlight = view.kind !== "browse" && view.kind !== "title" && view.kind !== "add-by";

  return (
    <PaletteContent
      key={`${stack.length}-${view.kind}-${generation}`}
      aria-label="Command palette"
      autoHighlight={autoHighlight ? "always" : false}
      footer={footer}
      footerActionLabel={footerActionLabel}
      footerTrailing={footerTrailing}
      inputAccessory={inputAccessory}
      inputProps={{
        placeholder,
        className: inputClassName,
        onKeyDown: handleKeyDown,
        // The one box is a new task's title, or a search.
        spellCheck: view.kind === "title",
        ...(startAddon ? { startAddon } : {}),
      }}
      mode="none"
      items={itemValues}
      onItemHighlighted={(value) => setHighlighted(typeof value === "string" ? value : null)}
      onValueChange={handleQueryChange}
      showBackHint={isSubmenu}
      value={query}
    >
      {preamble}
      <PaletteResults groups={groups} emptyStateMessage={emptyStateMessage} />
    </PaletteContent>
  );
}
