import type { PaletteIntent } from "~/state/ui";

/** What New task opens: a task in the project the board is filtered to, else (none, or several) asking which. */
export const newTaskIntent = (projectFilter: ReadonlyArray<string>) =>
  ({
    kind: "new-task",
    projectId: projectFilter.length === 1 ? projectFilter[0] : undefined,
  }) satisfies PaletteIntent;
