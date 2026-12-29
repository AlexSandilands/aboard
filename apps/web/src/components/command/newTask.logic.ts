import type { PaletteIntent } from "~/state/ui";

/** What New task opens: a task in the one project the board shows, else (all, or several) asking which. */
export const newTaskIntent = (projectFilter: ReadonlyArray<string>) =>
  ({
    kind: "new-task",
    projectId: projectFilter.length === 1 ? projectFilter[0] : undefined,
  }) satisfies PaletteIntent;
