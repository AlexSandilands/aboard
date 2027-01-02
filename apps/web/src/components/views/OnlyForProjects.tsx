import { parseProjectScope, type BoardFilterParams } from "@repo/contracts";
import { useState } from "react";
import { useBoardSelect } from "~/state/queries";
import { onlyForText, withProjectChoice } from "./views.logic";

/**
 * The choice whether a view goes to some projects or keeps the ones the board shows when it is applied. `filters` are the
 * view's with the projects it could go to, `tied` is the choice to start from. Gives the filters to save, and the
 * projects' names for `OnlyForProjects`.
 */
export function useOnlyForProjects(filters: BoardFilterParams, tied: boolean) {
  const [chosen, setChosen] = useState(tied);
  const projects = useBoardSelect((board) => board.projects);
  const names = parseProjectScope(
    filters.project,
    projects?.map((project) => project.id),
  ).map((id) => projects?.find((project) => project.id === id)?.title ?? id);
  return { ...withProjectChoice(filters, chosen), names, offered: Boolean(filters.project), onChange: setChosen };
}

/** "Only for web-shop": shown when there are projects to tie the view to. */
export function OnlyForProjects({
  choice: { offered, names, checked, must, onChange },
}: {
  choice: ReturnType<typeof useOnlyForProjects>;
}) {
  if (!offered) return null;
  return (
    <label className="flex w-fit max-w-full cursor-pointer items-center gap-2 text-sm has-disabled:cursor-default has-disabled:text-muted-foreground max-md:min-h-11 max-md:text-base">
      <input
        type="checkbox"
        className="size-4 shrink-0 accent-primary"
        checked={checked}
        disabled={must}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <span className="min-w-0 truncate">{onlyForText(names)}</span>
    </label>
  );
}
