import type { Project } from "@repo/contracts";
import { useState } from "react";
import { Input } from "~/components/ui/input";
import { useUpdateProject } from "~/state/mutations";
import { useHoldsDraft } from "~/lib/drafts";
import { SettingsRow } from "../shell/settingsLayout";

/** What a project has instead of a folder: the repository agents and machines know it by. */
export function ProjectRepositoryRow({ project }: { project: Project }) {
  const updateProject = useUpdateProject();
  const [value, setValue] = useState(project.repository ?? "");
  // Not by the value: the server keeps an address in its own form.
  const [typed, setTyped] = useState(false);
  useHoldsDraft(typed);
  const save = () => {
    setTyped(false);
    const next = value.trim() || null;
    if (next === project.repository) return;
    updateProject.mutate({ id: project.id, repository: next }, { onError: () => setValue(project.repository ?? "") });
  };
  return (
    <SettingsRow
      id="project.general.repository"
      title="Repository"
      description={
        project.onMachine
          ? "None: it is known by its folder on a machine. Once that folder has a git remote other machines can use, or you give an address here, the project is known by that instead, and any machine can work on it."
          : "How agents and machines know this project. Any git address works."
      }
      control={
        <Input
          aria-label="Repository address"
          size="sm"
          className="font-mono sm:w-72"
          placeholder="github.com/owner/repo"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setTyped(true);
          }}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      }
    />
  );
}
