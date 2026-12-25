import type { Project } from "@repo/contracts";
import { useLocation } from "@tanstack/react-router";
import { ChevronRightIcon, PlusIcon, SearchIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { machineUsable, runsOnMachines } from "~/components/task/runOn.logic";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { useBoards } from "~/state/boards";
import { useFleet } from "~/state/fleet";
import { useDeleteProject, useUpdateProject } from "~/state/mutations";
import { useBoard, useSettings } from "~/state/queries";
import { usePalette, useSettingsNav } from "~/state/ui";
import {
  DetailBody,
  DetailHeader,
  DetailSection,
  SplitBack,
  SplitCard,
  SplitList,
  SplitListAction,
  SplitListItem,
} from "../agents/SplitCard";
import { useSplitScroll } from "../agents/useSplitScroll";
import { ProjectPlanSkillRow } from "../PlanSkillRows";
import { MoveProjectDialog } from "../projects/MoveProjectDialog";
import { canMoveProject } from "../projects/moveProject.logic";
import { ProjectChecklistSection } from "../projects/ProjectChecklistSection";
import { MachineFolderRow } from "../projects/ProjectMachineFolderRow";
import { ProjectOnMachineRow } from "../projects/ProjectOnMachineRow";
import { ProjectRepositoryRow } from "../projects/ProjectRepositoryRow";
import { ProjectReviewerRow } from "../projects/ProjectReviewerRow";
import { ProjectRunOnRow } from "../projects/ProjectRunOnRow";
import { useArchivedProjects, useUnarchiveProject } from "../projects/useArchivedProjects";
import { ProjectReviewSkillRow } from "../ReviewSettingsSection";
import { BlurInput } from "../shell/BlurInput";
import { SettingsNote, SettingsRow, SettingsSubsection } from "../shell/settingsLayout";
import { useScopeParam, useSettingsScope } from "../shell/SettingsScope";
import { filterProjects, PROJECT_FILTER_FROM, shortRepository } from "../shell/settingsScope.logic";
import { SettingsScroller, SettingsTopBar } from "../shell/SettingsShell";

// The picker pulls in lucide's full icon index; load it only when someone picks an icon.
const ProjectIconPickerDialog = lazy(() =>
  import("~/components/project/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

const ARCHIVED_ID = "board.data.archived-projects";

const taskWords = (count: number) => (count === 1 ? "1 task" : `${count} tasks`);

function ProjectTile({ project, large = false }: { project: Project; large?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg bg-foreground/6 dark:bg-foreground/8",
        large ? "size-10" : "size-6",
      )}
    >
      <ProjectFavicon title={project.title} icon={project.icon} className={large ? "size-5" : "size-3.5"} />
    </span>
  );
}

/**
 * Settings › Projects: the projects down the left, with the archived ones folded away below them, and the picked one's
 * settings on the right: itself, where it runs, what it sets over the board's, and archive, move and delete.
 */
export function ProjectSettingsPage() {
  const board = useBoard();
  const requested = useScopeParam();
  const hash = useLocation({ select: (location) => location.hash });
  const { project, projects, setScope } = useSettingsScope();
  const boards = useBoards().data;
  const updateProject = useUpdateProject();
  const deleteProject = useDeleteProject();
  const unarchive = useUnarchiveProject();
  // Held here, not in the project's detail: once it has moved the project is gone from this board, and the dialog
  // still says how the move went. Archive and delete are here for the same reason, for their toasts.
  const [moving, setMoving] = useState<{ project: Project; board?: string } | null>(null);
  const list = useRef<HTMLDivElement>(null);

  // On a phone, one at a time: the list, or a project once it is picked or a link leads to one of its settings.
  const opened = project !== null && hash !== ARCHIVED_ID && (requested === project.id || hash.startsWith("project."));
  const keepPlace = useSplitScroll(list, opened);
  const back = () => setScope(null);

  const archive = (target: Project) =>
    updateProject.mutate(
      { id: target.id, archived: true },
      {
        onSuccess: () => {
          back();
          toastManager.add({
            type: "success",
            title: `${target.title} archived`,
            description: "It's under Archived, below your projects.",
            actionProps: { children: "Undo", onClick: () => unarchive.mutate(target.id) },
          });
        },
      },
    );
  const remove = (target: Project) =>
    deleteProject.mutate(target.id, {
      onSuccess: () => {
        back();
        toastManager.add({ type: "success", title: "Project deleted", description: target.title });
      },
    });

  return (
    <>
      <SettingsTopBar page="projects" />
      <SettingsScroller fit>
        {!board.data ? (
          <SettingsNote>{board.error ? board.error.message : "Loading projects..."}</SettingsNote>
        ) : (
          <SplitCard
            panes={project?.id ?? ""}
            detailOpen={opened}
            list={
              <ProjectList
                listRef={list}
                projects={projects}
                selected={project?.id ?? null}
                onPick={(id) => {
                  keepPlace();
                  setScope(id);
                }}
              />
            }
          >
            {project ? (
              // Keyed so per-project drafts (the name field, the folder browser) start fresh on a switch.
              <ProjectDetail
                key={project.id}
                project={project}
                general={project.id === board.data.generalProjectId}
                busy={updateProject.isPending || deleteProject.isPending}
                onBack={back}
                onArchive={() => archive(project)}
                onDelete={() => remove(project)}
                onMove={
                  boards && canMoveProject(boards, project.id === board.data.generalProjectId)
                    ? (target) => setMoving({ project, board: target })
                    : null
                }
              />
            ) : (
              <SettingsNote>No projects yet.</SettingsNote>
            )}
          </SplitCard>
        )}
      </SettingsScroller>
      {moving && boards ? (
        <MoveProjectDialog
          project={moving.project}
          board={moving.board}
          list={boards}
          onClose={() => setMoving(null)}
        />
      ) : null}
    </>
  );
}

function ProjectList({
  listRef,
  projects,
  selected,
  onPick,
}: {
  listRef: React.RefObject<HTMLDivElement | null>;
  projects: readonly Project[];
  selected: string | null;
  onPick: (id: string) => void;
}) {
  const [filter, setFilter] = useState("");
  // Opened on a project further down: the list starts there.
  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (row && listRef.current)
      listRef.current.scrollTop = Math.max(0, row.offsetTop - listRef.current.clientHeight / 2);
  }, [listRef, projects.length]);
  const filtered = projects.length >= PROJECT_FILTER_FROM;
  const shown = filtered ? filterProjects(projects, filter) : projects;
  return (
    <SplitList label="Projects">
      {filtered ? (
        <label className="flex shrink-0 items-center gap-2.5 px-3 sm:px-4">
          <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            type="search"
            aria-label="Filter projects"
            placeholder={`Filter ${projects.length} projects`}
            className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && shown[0]) onPick(shown[0].id);
              if (event.key === "Escape" && filter) {
                // The first Esc clears the box; the window's own Esc (back to the board) is for the next.
                event.preventDefault();
                event.stopPropagation();
                setFilter("");
              }
            }}
          />
        </label>
      ) : null}
      <div
        ref={listRef}
        className="relative @min-[48rem]/split:min-h-0 @min-[48rem]/split:overflow-y-auto @min-[48rem]/split:overscroll-contain [&_[role=option]]:py-2"
      >
        {shown.map((project) => (
          <SplitListItem
            key={project.id}
            icon={<ProjectTile project={project} />}
            title={project.title}
            selected={project.id === selected}
            onSelect={() => onPick(project.id)}
          />
        ))}
        {filtered && shown.length === 0 ? (
          <p className="m-0 px-3 py-3 text-sm text-muted-foreground sm:px-4">No project matches.</p>
        ) : null}
      </div>
      {/* A box of its own, so the list draws its rule above it. */}
      <EditingControls className="shrink-0">
        <SplitListAction
          icon={<PlusIcon className="size-4 shrink-0" />}
          label="Add project"
          onClick={() => usePalette.getState().openPalette({ kind: "add-project" })}
        />
      </EditingControls>
      <ArchivedProjects />
    </SplitList>
  );
}

/** Finished projects are rarely wanted: one line until it is opened. */
function ArchivedProjects() {
  const archived = useArchivedProjects(true);
  const unarchive = useUnarchiveProject();
  const target = useSettingsNav((s) => s.scrollTarget);
  const [open, setOpen] = useState(() => window.location.hash === `#${ARCHIVED_ID}`);
  // A link or a search pick that leads here opens it.
  const [seen, setSeen] = useState<number | null>(null);
  if (target && target.nonce !== seen) {
    setSeen(target.nonce);
    if (target.id === ARCHIVED_ID) setOpen(true);
  }
  const projects = archived.data ?? [];
  if (archived.error)
    return <SettingsNote>Couldn&apos;t load archived projects: {archived.error.message}</SettingsNote>;
  if (projects.length === 0) return null;
  return (
    <Collapsible id="board.data.archived-projects" className="shrink-0" open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 sm:px-4">
        <ChevronRightIcon
          aria-hidden
          className={cn("size-4 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")}
        />
        Archived
        <span className="ms-auto text-xs tabular-nums">{projects.length}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <EditingControls>
          <div className="max-h-60 overflow-y-auto pb-1">
            {projects.map((project) => (
              <div key={project.id} className="flex items-center gap-3 py-1.5 ps-3 pe-2 sm:ps-4 sm:pe-3">
                <span className="opacity-50">
                  <ProjectTile project={project} />
                </span>
                <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{project.title}</span>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={`Restore ${project.title}`}
                  disabled={unarchive.isPending}
                  onClick={() => unarchive.mutate(project.id)}
                >
                  Restore
                </Button>
              </div>
            ))}
          </div>
        </EditingControls>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function ProjectDetail({
  project,
  general,
  busy,
  onBack,
  onArchive,
  onDelete,
  onMove,
}: {
  project: Project;
  /** Whether it is the project for work that isn't code, which has a repository only if it was given one. */
  general: boolean;
  busy: boolean;
  onBack: () => void;
  onArchive: () => void;
  onDelete: () => void;
  /** With the board to offer first: null when it can't move to another board. */
  onMove: ((board?: string) => void) | null;
}) {
  const settings = useSettings().data;
  const board = useBoard().data;
  const updateProject = useUpdateProject();
  // Every one that joined counts for the choice; only those that can be asked have a folder to show.
  const joined = useFleet().data?.machines ?? [];
  const machines = joined.filter(machineUsable);
  const [pickingIcon, setPickingIcon] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const tasks = board?.tasks.filter((t) => t.projectId === project.id).length ?? 0;
  // A folder on a machine is chosen in its own row (ProjectOnMachineRow), not set up on each machine.
  const placed = runsOnMachines(project) && !project.onMachine;
  const about = general
    ? "Work that isn't code"
    : project.repository
      ? shortRepository(project.repository)
      : "No repository yet";
  return (
    <DetailBody>
      <SplitBack label="All projects" onBack={onBack} />
      <EditingControls>
        <DetailHeader
          icon={<ProjectTile project={project} large />}
          title={project.title}
          subtitle={`${about} · ${taskWords(tasks)}`}
        />
        <SettingsSubsection id="project.general">
          <DetailSection title="Project">
            <SettingsRow
              id="project.general.name"
              title="Name"
              control={
                <BlurInput
                  aria-label="Project name"
                  size="sm"
                  className="sm:w-56"
                  value={project.title}
                  onSave={(next) => {
                    const title = next.trim();
                    if (!title) return false;
                    return title === project.title ? false : updateProject.mutateAsync({ id: project.id, title });
                  }}
                />
              }
            />
            <SettingsRow
              id="project.general.icon"
              title="Icon"
              description={project.icon ? undefined : "Automatic, from the name."}
              control={
                <>
                  {project.icon ? (
                    <Button
                      size="sm"
                      variant="ghost-muted"
                      onClick={() => updateProject.mutate({ id: project.id, icon: null })}
                    >
                      Reset
                    </Button>
                  ) : null}
                  <Button size="sm" variant="outline" onClick={() => setPickingIcon(true)}>
                    <ProjectFavicon title={project.title} icon={project.icon} className="size-4" />
                    Change
                  </Button>
                </>
              }
            />
            {project.onMachine || (!project.repository && !general) ? (
              <ProjectOnMachineRow
                key={project.onMachine ? `${project.onMachine.machineId}:${project.onMachine.folder}` : "none"}
                project={project}
                onMachine={project.onMachine ?? null}
                onMove={onMove}
              />
            ) : null}
            {/* General has none unless it was given one, which can still be changed or taken off. */}
            {general && !project.repository ? null : (
              <ProjectRepositoryRow key={project.repository} project={project} />
            )}
            {/* One machine: its folder is all there is to say about where it runs. */}
            {placed && joined.length === 1 && machines[0] ? (
              <MachineFolderRow project={project} machine={machines[0]} title="Folder" />
            ) : null}
          </DetailSection>
          {placed && joined.length > 1 ? (
            <DetailSection title="Where it runs">
              <ProjectRunOnRow project={project} />
              {machines.map((machine) => (
                <MachineFolderRow key={machine.id} project={project} machine={machine} title={machine.name} />
              ))}
            </DetailSection>
          ) : null}
        </SettingsSubsection>
        {settings ? (
          <SettingsSubsection id="project.overrides">
            <DetailSection
              title="Planning and review"
              info="Every project uses what Tasks says until you pick something else here."
            >
              <ProjectPlanSkillRow project={project} settings={settings} />
              <ProjectReviewSkillRow project={project} settings={settings} />
              <ProjectReviewerRow project={project} />
            </DetailSection>
          </SettingsSubsection>
        ) : null}
        <ProjectChecklistSection project={project} />
        <SettingsSubsection id="project.danger-zone">
          <DetailSection title="Archive or delete">
            <SettingsRow
              id="project.danger-zone.archive"
              title="Finished with this project?"
              description="Archiving hides it and keeps everything. Deleting removes it and all its tasks for good."
            >
              <div className="flex flex-wrap items-center gap-2 pt-3">
                <Button size="sm" variant="outline" disabled={busy} onClick={onArchive}>
                  Archive
                </Button>
                {onMove ? (
                  <Button id="project.danger-zone.move" size="sm" variant="outline" onClick={() => onMove()}>
                    Move to another board…
                  </Button>
                ) : null}
                <Button
                  id="project.danger-zone.delete"
                  size="sm"
                  variant="destructive-outline"
                  className="ms-auto"
                  disabled={busy}
                  onClick={() => setDeleting(true)}
                >
                  Delete…
                </Button>
              </div>
            </SettingsRow>
          </DetailSection>
        </SettingsSubsection>
        {pickingIcon ? (
          <Suspense fallback={null}>
            <ProjectIconPickerDialog
              projectId={project.id}
              onMachine={project.onMachine}
              title={project.title}
              value={project.icon}
              open={pickingIcon}
              onOpenChange={setPickingIcon}
              onSave={(icon) => updateProject.mutate({ id: project.id, icon })}
            />
          </Suspense>
        ) : null}
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title={`Delete ${project.title}?`}
          // No count: the board's leaves out the archived and recently deleted tasks, which go too.
          description="The project and all its tasks will be deleted, archived and recently deleted ones too, with their plans, links and Logbook. This can't be undone."
          confirmLabel="Delete project"
          onConfirm={onDelete}
        />
      </EditingControls>
    </DetailBody>
  );
}
