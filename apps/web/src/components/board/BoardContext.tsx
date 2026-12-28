import type { AppSettings, Project, T3IntegrationStatus } from "@repo/contracts";
import type { TasksView } from "~/components/list/list.logic";
import { createContext, use, type RefObject } from "react";

/**
 * Board-wide values cards need but that rarely change. Kept out of card props so memoized
 * cards only re-render when their own task object or selection changes.
 */
export interface BoardContextValue {
  /** Which view the cards are in. In the list a moved task goes out of sight, so its menu says where it went. */
  view: TasksView;
  /**
   * Opens the panel for a card the pointer is on, so the board stays where it is. Given the click, an Alt+click opens
   * the task window and a double-click's second click expands the task the first opened (see `cardClickOpens`).
   */
  openTask: (taskId: string, click?: { altKey: boolean; detail: number }) => void;
  /** Opens the panel and scrolls the board to the task's card, for a link on a card that leads to another task. */
  revealTask: (taskId: string) => void;
  /** Opens the panel on the task with its plan editor open, for a card menu's Write plan. */
  openPlanEditor: (taskId: string) => void;
  /** Set while a drag finishes so the click that ends it does not open the panel. */
  suppressClickRef: RefObject<boolean>;
  t3: T3IntegrationStatus;
  settings: AppSettings | undefined;
  projects: ReadonlyArray<Project>;
  labelColors: Readonly<Record<string, number>>;
}

export const BoardContext = createContext<BoardContextValue | null>(null);

export function useBoardContext(): BoardContextValue {
  const value = use(BoardContext);
  if (!value) throw new Error("useBoardContext must be used inside <Board>.");
  return value;
}
