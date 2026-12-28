import { taskNumberValue, type BoardSnapshot } from "@repo/contracts";
import { useMemo } from "react";
import { useOpenTask } from "~/components/board/boardNavigation";
import { useBoardSelect } from "~/state/queries";
import type { TaskLinks } from "./Markdown";

const numbersOf = (board: BoardSnapshot) =>
  board.tasks.map((t): [number | string, string] => [taskNumberValue(t), t.id]);

/**
 * Makes "#N" in Markdown a link to that task on the board: it opens in the panel and the board scrolls to its card.
 * `beforeOpen` runs first, for a dialog that has to close. Numbers of tasks the board doesn't have (archived ones
 * included) stay text.
 */
export function useTaskLinks(beforeOpen?: () => void): TaskLinks {
  // Only the numbers: a task's text isn't drawn again, all its Markdown with it, as some other task changes.
  const tasks = useBoardSelect(numbersOf);
  const openTask = useOpenTask();
  return useMemo<TaskLinks>(() => {
    // A task a machine numbered is keyed by its text ("E7"), so it never shares a key with the board's #7.
    const ids = new Map<number | string, string>(tasks);
    return {
      isKnown: (number) => ids.has(number),
      onOpen: (number) => {
        const id = ids.get(number);
        if (!id) return;
        beforeOpen?.();
        void openTask(id);
      },
    };
  }, [tasks, openTask, beforeOpen]);
}
