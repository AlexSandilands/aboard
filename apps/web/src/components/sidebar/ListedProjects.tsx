import type { Project } from "@repo/contracts";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { useReadOnly } from "~/state/connection";
import { useUnlistedProjects } from "~/state/queries";
import { SortableProjects, useSortableProject } from "./SortableProjects";
import { useSetProjectListed } from "./useSidebarProjects";

export const LISTED_PROJECTS_LABEL = "Choose which projects are listed";

/** What the button beside the Projects heading opens: a switch for each project's place in the sidebar's list. */
export function ListedProjects({ projects }: { projects: ReadonlyArray<Project> }) {
  const { saved, failed, isFetching, refetch } = useUnlistedProjects();
  const setListed = useSetProjectListed(projects);
  return (
    <div className="p-2">
      <div className="px-2 pt-1 pb-2">
        <h2 className="text-sm font-medium">Listed in the sidebar</h2>
        <p className="text-xs text-muted-foreground">The board doesn't change. The rest go under “more”.</p>
      </div>
      {failed ? (
        <div className="flex items-center justify-between gap-2 px-2 pb-2">
          <p role="alert" className="text-xs text-destructive-foreground">
            Couldn't read which are listed.
          </p>
          <Button size="xs" variant="outline" busy={isFetching} onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      ) : null}
      <SortableProjects projects={projects} allIds={projects.map((p) => p.id)} className="gap-0">
        {(project) => (
          <ListedRow
            key={project.id}
            project={project}
            listed={saved ? !saved.includes(project.id) : null}
            onChange={(listed) => setListed(project.id, listed)}
          />
        )}
      </SortableProjects>
    </div>
  );
}

function ListedRow({
  project,
  listed,
  onChange,
}: {
  project: Project;
  /** Null until the settings are read. */
  listed: boolean | null;
  onChange: (listed: boolean) => void;
}) {
  const { row, pointerHandle } = useSortableProject(project.id);
  const readOnly = useReadOnly();
  return (
    <li {...row}>
      {/* Dragged by the pointer alone: Space is the switch's. */}
      <label
        {...pointerHandle}
        className="flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm hover:bg-accent"
      >
        <ProjectFavicon title={project.title} icon={project.icon} className="size-4" />
        <span className="min-w-0 flex-1 truncate">{project.title}</span>
        <Switch
          size="sm"
          aria-label={`List ${project.title}`}
          checked={listed ?? false}
          disabled={readOnly || listed === null}
          onCheckedChange={onChange}
        />
      </label>
    </li>
  );
}
