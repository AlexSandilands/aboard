import {
  REPOSITORY_ELSEWHERE_PATH,
  repositoryUrl,
  type Machine,
  type Project,
  type ProjectOnMachine,
  type RepositoryElsewhere,
} from "@repo/contracts";
import { useQuery } from "@tanstack/react-query";
import { GitBranchIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { FolderBrowser } from "~/components/machines/FolderBrowser";
import { MachinePicker } from "~/components/machines/MachinePicker";
import { api } from "~/lib/api";
import { useHoldsDraft } from "~/lib/drafts";
import { useBoards } from "~/state/boards";
import { useFleet } from "~/state/fleet";
import { useUpdateProject } from "~/state/mutations";
import { useBoardProjects } from "~/state/queries";
import { noticedRemote, remoteNotice } from "./folderRemote.logic";
import { useArchivedProjects } from "./useArchivedProjects";
import { SettingsRow } from "../shell/settingsLayout";

const NO_MACHINES: Machine[] = [];
const NO_PROJECTS: Project[] = [];
const NOWHERE: RepositoryElsewhere[] = [];

/** The name of the machine a project's folder is on; null once that machine is removed from the board. */
export const onMachineName = (onMachine: ProjectOnMachine, machines: readonly Pick<Machine, "id" | "name">[]) =>
  machines.find((m) => m.id === onMachine.machineId)?.name ?? null;

/**
 * A project with no repository is keyed by a folder on one machine
 * (docs/features/cortex.md#projects-by-machine-and-folder): which, and where its tasks run. Change points it at a
 * folder on that machine or another, as when the machine was removed; a project with neither key (moved from a computer
 * none of whose runners was one of the board's machines) chooses one. Once the folder has a git remote, it says that the
 * board keys the project by that repository by itself (cortex.md#adding-a-folder) and offers to do it now, asks whether
 * to when its host may be an SSH alias, or offers to move it to the board that has the repository's project. `onMove`
 * opens the project move with a board chosen; null when the viewer can't move projects.
 */
export function ProjectOnMachineRow({
  project,
  onMachine,
  onMove,
}: {
  project: Project;
  onMachine: ProjectOnMachine | null;
  onMove: ((board: string) => void) | null;
}) {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const projects = useBoardProjects() ?? NO_PROJECTS;
  const remote = noticedRemote(project);
  // Only someone who can move projects is offered another board, and only then is the server asked which has it.
  const elsewhere = useQuery({
    queryKey: ["repositoryElsewhere", remote],
    queryFn: ({ signal }) =>
      api<RepositoryElsewhere[]>(`${REPOSITORY_ELSEWHERE_PATH}?address=${encodeURIComponent(repositoryUrl(remote!))}`, {
        signal,
      }),
    enabled: remote !== null && onMove !== null,
  });
  // The board's snapshot leaves archived projects out, though one of the repository still takes its calls (and the
  // repository), so it is this board's project of it too.
  const archived = useArchivedProjects(remote !== null).data;
  const thisBoard = useMemo(() => (archived ? [...projects, ...archived] : projects), [projects, archived]);
  // Until the boards are known, whether this viewer is offered the other boards isn't either.
  const boardsKnown = useBoards().data !== undefined;
  const notice = remoteNotice(
    project,
    thisBoard,
    !boardsKnown || !archived ? null : onMove === null ? NOWHERE : (elsewhere.data ?? null),
  );
  const updateProject = useUpdateProject();
  const [editing, setEditing] = useState(false);
  useHoldsDraft(editing);
  const name = onMachine ? onMachineName(onMachine, machines) : null;
  const [machineId, setMachineId] = useState<string | null>(null);
  const [folder, setFolder] = useState("");
  const [browsing, setBrowsing] = useState(false);
  // Filled as the form opens, not at mount: the machines may not have loaded then, and a cancelled draft isn't kept.
  const openEdit = () => {
    // The picker moves an offline machine's choice to one that can be asked, and starts on this computer in the app.
    setMachineId(onMachine && name ? onMachine.machineId : null);
    setFolder(onMachine?.folder ?? "");
    setBrowsing(false);
    setEditing(true);
  };
  const save = () => {
    if (!machineId) return;
    const next = { machineId, folder: folder.trim() };
    if (!next.folder) return;
    if (next.machineId === onMachine?.machineId && next.folder === onMachine.folder) return setEditing(false);
    updateProject.mutate({ id: project.id, onMachine: next }, { onSuccess: () => setEditing(false) });
  };
  return (
    <SettingsRow
      id="project.general.on-machine"
      title="Folder"
      description={
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1.5">
            {name ? (
              <Badge variant="outline">On {name}</Badge>
            ) : (
              <Badge variant="warning">{onMachine ? "Machine removed" : "No machine"}</Badge>
            )}
          </span>
          {onMachine ? <span className="font-mono break-all">{onMachine.folder}</span> : null}
          <span>
            {name
              ? `It has no repository, so it is known by this folder on ${name}, and its tasks run there only.`
              : onMachine
                ? "Its machine was removed from the board, so nothing runs for it: choose its folder on another machine."
                : "It has no repository and no folder on a machine, so nothing runs for it and agents can name it only by id: choose the machine its folder is on, or give it a repository."}
          </span>
        </span>
      }
      control={
        editing ? null : (
          <Button size="sm" variant="outline" disabled={machines.length === 0} onClick={openEdit}>
            {onMachine ? "Change" : "Choose"}
          </Button>
        )
      }
    >
      {notice && !editing ? (
        <Alert variant="info" controlAlignment="first-line" className="mt-3">
          <GitBranchIcon />
          {/* Its own layout rather than AlertAction: beside the text, the button leaves a phone's text a word wide. */}
          <AlertDescription className="flex-col gap-2 break-words sm:flex-row sm:items-center sm:gap-3">
            <span className="min-w-0 flex-1">
              {notice.kind === "key" ? (
                <>
                  This folder now has a git remote, <span className="font-mono">{notice.remote}</span>: the project is
                  known by it once nothing works there, with this folder as its checkout, unless this is a subfolder or
                  a worktree. Then any machine can work on it.
                </>
              ) : notice.kind === "alias" ? (
                <>
                  This folder has a git remote, <span className="font-mono">{notice.remote}</span>, whose host may be a
                  name only its machine knows, such as an SSH alias. If it is, point the folder&apos;s origin at the
                  repository&apos;s real address, and the project is known by that. Otherwise use this one.
                </>
              ) : notice.kind === "here" ? (
                <>
                  This folder now has a git remote, <span className="font-mono">{notice.remote}</span>, and{" "}
                  {notice.project.title} on this board is that repository&apos;s project: agents&apos; calls naming the
                  repository go there.
                </>
              ) : (
                <>
                  This folder now has a git remote, <span className="font-mono">{notice.remote}</span>, whose project is{" "}
                  {notice.found.project.title} on {notice.found.board.name}: move this project there to put its tasks
                  into it.
                </>
              )}
            </span>
            {notice.kind === "key" || notice.kind === "alias" ? (
              <Button
                size="sm"
                variant="outline"
                className="shrink-0 self-start sm:self-center"
                busy={updateProject.isPending}
                onClick={() => updateProject.mutate({ id: project.id, repository: repositoryUrl(notice.remote) })}
              >
                {notice.kind === "key" ? "Do it now" : "Use this address"}
              </Button>
            ) : notice.kind === "elsewhere" && onMove ? (
              <Button
                size="sm"
                variant="outline"
                className="shrink-0 self-start sm:self-center"
                onClick={() => onMove(notice.found.board.id)}
              >
                Move to {notice.found.board.name}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {editing ? (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            {/* The machine first: its folders are what Browse lists, and offline ones can't be asked. */}
            <MachinePicker
              value={machineId}
              onChange={(id) => {
                if (id !== machineId) setBrowsing(false);
                setMachineId(id);
              }}
              label="Machine"
              className="sm:w-44"
            />
            <Input
              aria-label="Folder on the machine"
              size="sm"
              className="min-w-0 flex-1 font-mono"
              placeholder="/home/me/notes"
              value={folder}
              onChange={(event) => setFolder(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") save();
                if (event.key === "Escape") setEditing(false);
              }}
            />
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={!machineId} onClick={() => setBrowsing((open) => !open)}>
                Browse…
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button size="sm" busy={updateProject.isPending} disabled={!machineId || !folder.trim()} onClick={save}>
                Save
              </Button>
            </div>
          </div>
          {browsing && machineId ? (
            <FolderBrowser
              key={machineId}
              machineId={machineId}
              machineName={machines.find((m) => m.id === machineId)?.name ?? "the machine"}
              start={folder}
              onPick={(path) => {
                setFolder(path);
                setBrowsing(false);
              }}
              onCancel={() => setBrowsing(false)}
            />
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
