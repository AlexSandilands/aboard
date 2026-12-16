import type { Project } from "@repo/contracts";
import { ClockIcon, FolderIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { withTrailingSeparator } from "~/components/command/palette.logic";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { useCancelProjectWaiting, useDeleteProject, useUpdateProject } from "~/state/mutations";
import { useBoards } from "~/state/boards";
import { useBoard, useInCloud, useSettings } from "~/state/queries";
import { ProjectReviewerRow } from "../agents/OperationsSection";
import { FolderPicker } from "../FolderPicker";
import { ProjectPlanSkillRow } from "../PlanSkillSection";
import { ProjectReviewSkillRow } from "../ReviewSettingsSection";
import { MoveProjectDialog } from "../MoveProjectDialog";
import { canMoveProject } from "../moveProject.logic";
import { useSettingsScope } from "../SettingsScope";
import {
  SettingsGroup,
  SettingsLink,
  SettingsNote,
  SettingsRow,
  SettingsSection,
  SettingsSubsection,
} from "../settingsLayout";
import { SettingsScroller, SettingsTopBar } from "../SettingsShell";
import { heldDeleteNote, heldInProject, projectWaitingText, projectWaitToast } from "../projectWaiting.logic";
import { useUnarchiveProject } from "../useArchivedProjects";
import { ProjectChecklistSection } from "~/components/settings/ProjectChecklistSection";
import { ProjectMachineFolderRows } from "~/components/settings/ProjectMachineFolderRows";
import { ProjectOnMachineRow } from "~/components/settings/ProjectOnMachineRow";
import { ProjectRepositoryRow } from "~/components/settings/ProjectRepositoryRow";
import { ProjectRunOnRow } from "~/components/settings/ProjectRunOnRow";

// The picker pulls in lucide's full icon index; load it only when someone picks an icon.
const ProjectIconPickerDialog = lazy(() =>
  import("~/components/project/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

/**
 * Settings → Projects: the project chosen in the scope sentence, itself (name, icon, folder), the settings it sets over
 * the board's, and its danger zone. With All projects chosen it asks for one.
 */
export function ProjectSettingsPage() {
  const board = useBoard();
  const { project, projects } = useSettingsScope();
  const boards = useBoards().data;
  // Held here, not in the project's sections: once it has moved the project is gone from this board, and the dialog
  // still says how the move went.
  const [moving, setMoving] = useState<{ project: Project; board?: string } | null>(null);
  return (
    <>
      <SettingsTopBar group="project" />
      <SettingsScroller>
        {!board.data ? (
          <p className="px-3 text-sm text-muted-foreground sm:px-4">
            {board.error ? board.error.message : "Loading projects..."}
          </p>
        ) : projects.length === 0 ? (
          <p className="px-3 text-sm text-muted-foreground sm:px-4">
            No projects yet. Add one from the board&apos;s sidebar or the command palette.
          </p>
        ) : !project ? (
          <SettingsGroup>
            <Empty size="compact" className="min-h-0 gap-3 py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderIcon />
                </EmptyMedia>
                <EmptyTitle>Choose a project</EmptyTitle>
                <EmptyDescription>
                  Pick one in &ldquo;Settings for&rdquo; above to rename it, change its icon or folder, give it skills
                  or a reviewer of its own, or archive it. Archived projects are under{" "}
                  <SettingsLink to="board.data.archived-projects">Board › Data</SettingsLink>.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </SettingsGroup>
        ) : (
          // Keyed so per-project drafts (the name field, the folder browser) start fresh on a switch.
          <EditingControls key={project.id} className="space-y-8">
            <ProjectSections
              project={project}
              onMove={boards ? (target) => setMoving({ project, board: target }) : null}
            />
          </EditingControls>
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

/** `onMove`, with the board to offer first: null when it can't move to another board. */
function ProjectSections({ project, onMove }: { project: Project; onMove: ((board?: string) => void) | null }) {
  const updateProject = useUpdateProject();
  const inCloud = useInCloud();
  const deleteProject = useDeleteProject();
  const unarchive = useUnarchiveProject();
  const { setScope } = useSettingsScope();
  const [title, setTitle] = useState(project.title);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const board = useBoard();
  const boards = useBoards().data;
  const movable = onMove !== null && canMoveProject(boards, board.data?.generalProjectId === project.id);
  const settings = useSettings().data;
  const taskCount = board.data?.tasks.filter((t) => t.projectId === project.id).length ?? 0;
  const held = heldInProject(board.data?.tasks ?? [], project.id);
  const waiting = project.waiting;
  // After archiving or deleting, the scope goes back to All projects; not while it waits for held tasks, since the
  // project is still there and this page says so.
  const clearProject = () => setScope(null);

  function saveTitle() {
    const next = title.trim();
    if (!next) {
      setTitle(project.title);
      return;
    }
    if (next !== project.title) updateProject.mutate({ id: project.id, title: next });
  }

  function archive() {
    updateProject.mutate(
      { id: project.id, archived: true },
      {
        onSuccess: (answer) => {
          const waits = projectWaitToast(answer);
          if (waits) {
            toastManager.add({ type: "info", ...waits });
            return;
          }
          clearProject();
          toastManager.add({
            type: "success",
            title: "Project archived",
            description: `${project.title} is hidden from the board. Restore it from Settings › Board › Data.`,
            actionProps: { children: "Undo", onClick: () => unarchive.mutate(project.id) },
          });
        },
      },
    );
  }

  return (
    <>
      <SettingsSubsection id="project.general">
        <SettingsSection id="project.general.settings" title="General">
          <SettingsRow
            id="project.general.name"
            title="Name"
            description="Shown on the lane header and in the sidebar."
            control={
              <Input
                aria-label="Project name"
                size="sm"
                className="sm:w-56"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                onBlur={saveTitle}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.blur();
                  }
                }}
              />
            }
          />
          <SettingsRow
            id="project.general.icon"
            title="Icon"
            description={project.icon ? "A custom icon." : "Automatic, from the project name."}
            control={
              <>
                <span className="inline-flex size-7 items-center justify-center">
                  <ProjectFavicon title={project.title} icon={project.icon} className="size-5" />
                </span>
                {project.icon ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => updateProject.mutate({ id: project.id, icon: null })}
                  >
                    Reset
                  </Button>
                ) : null}
                <Button size="sm" variant="outline" onClick={() => setIconPickerOpen(true)}>
                  Choose icon
                </Button>
              </>
            }
          />
          {inCloud && (project.onMachine || (!project.repository && board.data?.generalProjectId !== project.id)) ? (
            <ProjectOnMachineRow
              key={project.onMachine ? `${project.onMachine.machineId}:${project.onMachine.folder}` : "none"}
              project={project}
              onMachine={project.onMachine ?? null}
              onMove={movable ? onMove : null}
            />
          ) : null}
          {inCloud ? (
            <ProjectRepositoryRow key={project.repository} project={project} />
          ) : (
            <SettingsRow
              id="project.general.folder"
              title="Workspace folder"
              description={
                project.workspaceRoot ? (
                  <span className="break-all font-mono">{project.workspaceRoot}</span>
                ) : (
                  "No folder, so agents can't match it by working directory."
                )
              }
              control={
                browsing ? null : (
                  <>
                    {project.workspaceRoot ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => updateProject.mutate({ id: project.id, workspaceRoot: null })}
                      >
                        Clear
                      </Button>
                    ) : null}
                    <Button size="sm" variant="outline" onClick={() => setBrowsing(true)}>
                      {project.workspaceRoot ? "Change" : "Choose"}
                    </Button>
                  </>
                )
              }
            >
              {browsing ? (
                <FolderPicker
                  initialPath={project.workspaceRoot ? withTrailingSeparator(project.workspaceRoot) : "~/"}
                  pending={updateProject.isPending}
                  onCancel={() => setBrowsing(false)}
                  onPick={(path) =>
                    updateProject.mutate(
                      { id: project.id, workspaceRoot: path },
                      { onSuccess: () => setBrowsing(false) },
                    )
                  }
                />
              ) : null}
            </SettingsRow>
          )}
          <ProjectRunOnRow project={project} />
          <ProjectMachineFolderRows project={project} />
          {inCloud ? null : (
            <SettingsRow
              id="project.general.t3-project"
              title="Linked T3 project"
              description="Set when the project is imported from T3 Code."
              control={
                project.t3ProjectId ? (
                  <span className="truncate font-mono text-xs text-muted-foreground">{project.t3ProjectId}</span>
                ) : (
                  <span className="text-xs text-muted-foreground">Not linked</span>
                )
              }
            />
          )}
        </SettingsSection>
      </SettingsSubsection>
      <ProjectChecklistSection project={project} />
      <SettingsSubsection id="project.overrides">
        <SettingsSection id="project.overrides.settings" title="This project's overrides">
          {settings ? (
            <>
              <ProjectPlanSkillRow project={project} settings={settings} />
              {inCloud ? null : (
                <>
                  <ProjectReviewSkillRow project={project} settings={settings} />
                  <ProjectReviewerRow project={project} />
                </>
              )}
            </>
          ) : (
            <SettingsNote>Loading settings...</SettingsNote>
          )}
        </SettingsSection>
      </SettingsSubsection>
      <SettingsSubsection id="project.danger-zone">
        <SettingsSection id="project.danger-zone.settings" title="Danger zone">
          {waiting ? <ProjectWaitingNotice project={project} /> : null}
          <SettingsRow
            id="project.danger-zone.archive"
            title="Archive project"
            description={
              <>
                Hides the lane and its tasks. Restore it any time from{" "}
                <SettingsLink to="board.data.archived-projects">Board › Data</SettingsLink>.
              </>
            }
            control={
              <Button size="sm" variant="outline" disabled={updateProject.isPending || !!waiting} onClick={archive}>
                Archive
              </Button>
            }
          />
          {movable ? (
            <SettingsRow
              id="project.danger-zone.move"
              title="Move to another board"
              description="Moves the project and all of its tasks to another board of this server, or to a new one."
              control={
                <Button size="sm" variant="outline" disabled={!!waiting} onClick={() => onMove?.()}>
                  Move…
                </Button>
              }
            />
          ) : null}
          <SettingsRow
            id="project.danger-zone.delete"
            title="Delete project"
            description="Permanently deletes the project and all of its tasks."
            control={
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={waiting?.action === "delete"}
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </Button>
            }
          />
        </SettingsSection>
      </SettingsSubsection>
      {iconPickerOpen ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            projectId={project.id}
            title={project.title}
            value={project.icon}
            open={iconPickerOpen}
            onOpenChange={setIconPickerOpen}
            onSave={(icon) => updateProject.mutate({ id: project.id, icon })}
          />
        </Suspense>
      ) : null}
      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogPopup className="max-w-md" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Delete {project.title}?</DialogTitle>
            <DialogDescription>
              {taskCount === 0
                ? "The project will be deleted. This can't be undone."
                : `The project and its ${taskCount === 1 ? "1 task" : `${taskCount} tasks`} will be deleted, including plans, links and Logbook. This can't be undone.`}
              {heldDeleteNote(held) ? ` ${heldDeleteNote(held)}` : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleteProject.isPending}
              onClick={() =>
                deleteProject.mutate(project.id, {
                  onSuccess: (answer) => {
                    setConfirmDelete(false);
                    const waits = projectWaitToast(answer);
                    if (waits) {
                      toastManager.add({ type: "info", ...waits });
                      return;
                    }
                    clearProject();
                    toastManager.add({ type: "success", title: "Project deleted", description: project.title });
                  },
                })
              }
            >
              Delete project
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

/** The project's archive or delete waiting for its held tasks to come back, with Cancel. */
function ProjectWaitingNotice({ project }: { project: Project }) {
  const cancel = useCancelProjectWaiting();
  if (!project.waiting) return null;
  return (
    <div
      role="status"
      className="mx-3 my-2 flex items-center justify-between gap-2 rounded-lg bg-warning/8 px-3 py-2 text-xs text-warning-foreground sm:mx-4 dark:bg-warning/16"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <ClockIcon aria-hidden className="size-3.5 shrink-0" />
        {projectWaitingText(project.waiting)}
      </span>
      <Button variant="ghost" size="xs" disabled={cancel.isPending} onClick={() => cancel.mutate(project.id)}>
        Cancel
      </Button>
    </div>
  );
}
