import type { Project } from "@repo/contracts";
import { DEFAULT_BRANCH_LABEL } from "~/components/task/targetBranch.logic";
import { TargetBranchPicker } from "~/components/task/TargetBranchPicker";
import { useUpdateProject } from "~/state/mutations";
import { SETTINGS_TEXT_WIDTH, SettingsRow } from "../shell/settingsLayout";

/**
 * Project settings › Target branch: what its tasks start from and go into unless a task or its epic says otherwise
 * (docs/features/github-prs.md#target-branches). Shown only for a project with a repository.
 */
export function ProjectTargetBranchRow({ project }: { project: Project }) {
  const updateProject = useUpdateProject({ errorTitle: "Couldn't set the target branch" });
  const branch = project.targetBranch ?? null;
  return (
    <SettingsRow
      id="project.general.target-branch"
      title="Target branch"
      description="Where this project's tasks start from and open their pull requests into."
      info="A task with a target of its own, or in an epic with a branch, uses that instead. Started tasks follow a change here too, but their pull requests aren't moved, and Sail doesn't merge one until it goes into the new branch. Sail merges into this branch only the tasks you allowed it to merge."
      control={
        <TargetBranchPicker
          projectId={project.id}
          value={branch}
          inherit={{ label: DEFAULT_BRANCH_LABEL, detail: "of the repository" }}
          ariaLabel="Target branch"
          size="sm"
          align="end"
          className={SETTINGS_TEXT_WIDTH}
          disabled={updateProject.isPending}
          onPick={(targetBranch) => updateProject.mutate({ id: project.id, targetBranch })}
        >
          {branch ?? DEFAULT_BRANCH_LABEL}
        </TargetBranchPicker>
      }
    />
  );
}
