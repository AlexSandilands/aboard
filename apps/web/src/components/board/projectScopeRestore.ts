import { boardRemembers } from "~/lib/boardAddress";
import { useProjectScope } from "~/state/ui";
import { createBoardRestorer } from "./projectScope.logic";

const restore = createBoardRestorer(() => useProjectScope.getState().projectIds);

/** The scope to put on the board the first time it is shown in this page load, if it is bare. Not before it is known what is remembered. */
export const restoreBoardScope: typeof restore = (pathname, search) =>
  boardRemembers() ? restore(pathname, search) : undefined;
