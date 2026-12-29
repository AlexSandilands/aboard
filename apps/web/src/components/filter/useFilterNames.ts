import type { BoardSnapshot, TaskSummary } from "@repo/contracts";
import { useMemo } from "react";
import { withArchived } from "~/components/board/board.logic";
import { useAppliedProjectFilter, useBoardFilters } from "~/components/board/boardNavigation";
import { useArchivedTasks, useBoard, useBoardSelect } from "~/state/queries";
import type { CountedTasks } from "./filterSuggest.logic";
import type { FilterNames } from "./filterTerms.logic";

const NO_TASKS: ReadonlyArray<TaskSummary> = [];

const labelsOf = (tasks: ReadonlyArray<TaskSummary>): string[] => [...new Set(tasks.flatMap((task) => task.labels))];

/** Unfinished epics first, and the newest of them. */
const epicsOf = (tasks: ReadonlyArray<TaskSummary>): FilterNames["epics"] =>
  tasks
    .filter((task) => task.kind === "epic")
    .sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || b.number - a.number)
    .map(({ id, number, numberPrefix, title }) => ({ id, number, title, ...(numberPrefix ? { numberPrefix } : {}) }));

const selectNames = ({ tasks, projects }: BoardSnapshot): FilterNames => ({
  labels: labelsOf(tasks).sort(),
  epics: epicsOf(tasks),
  projects: projects.map(({ id, title }) => ({ id, title })),
});

const NO_NAMES: FilterNames = { labels: [], epics: [], projects: [] };

/** What the filters' values are called: the board's labels, epics and projects, and the archived tasks' while they show. */
export function useFilterNames(): FilterNames {
  const { archived, labels, excluded } = useBoardFilters();
  const board = useBoardSelect(selectNames) ?? NO_NAMES;
  const archivedTasks = useArchivedTasks(archived).data;
  return useMemo(() => {
    const more = archived ? (archivedTasks ?? NO_TASKS) : NO_TASKS;
    const known = new Set(board.epics.map((epic) => epic.id));
    // One that is filtered by stays known when its last task loses it, so its chip can be edited.
    const chosen = excluded.flatMap(({ key, value }) => (key === "label" ? [value] : []));
    return {
      labels: [...new Set([...board.labels, ...labelsOf(more), ...labels, ...chosen])],
      epics: [...board.epics, ...epicsOf(more).filter((epic) => !known.has(epic.id))],
      projects: board.projects,
    };
  }, [board, archived, archivedTasks, labels, excluded]);
}

/**
 * The tasks the choices' numbers count, the archived ones too while they show. Follows every change to a task, so only
 * what is open uses it.
 */
export function useCountedTasks(): CountedTasks {
  const tasks = useBoard().data?.tasks ?? NO_TASKS;
  const { archived } = useBoardFilters();
  const archivedTasks = useArchivedTasks(archived).data;
  const scope = useAppliedProjectFilter();
  return useMemo(() => {
    const all = withArchived(tasks, archived ? archivedTasks : undefined);
    return { all, scoped: scope.length === 0 ? all : all.filter((task) => scope.includes(task.projectId)) };
  }, [tasks, archived, archivedTasks, scope]);
}
