import type { BoardEvent, BoardSnapshot } from "@repo/contracts";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { applyBoardEvent } from "./boardReducer";
import { queryKeys } from "./queryKeys";

type EventType = BoardEvent["type"];

/**
 * The queries each event refetches, by key prefix. useBoardEvents adds what an event does beyond this (writing the
 * board, a task's detail, a setting into the cache). A reconnect refetches every key here, since any of these events
 * may have been missed while the stream was down.
 */
export const EVENT_REFETCHES: Partial<Record<EventType, ReadonlyArray<QueryKey>>> = {
  "task.upserted": [
    queryKeys.archivedTasks,
    queryKeys.trash,
    // A rule's "last task" line follows that task (done, archived).
    queryKeys.recurring,
    // Whether Orchestrate has anything to look at follows the project's tasks.
    queryKeys.sailOrchestrateAll,
  ],
  "task.deleted": [
    queryKeys.archivedTasks,
    queryKeys.trash,
    queryKeys.recurring,
    queryKeys.sailOrchestrateAll,
    // Its notifications went with it, read or not.
    queryKeys.notifications,
  ],
  // Also sent when a switch or config changes, so another window's edit refreshes the lanes' scopes. The scopes
  // themselves (sailScopeAll) are refetched by useBoardEvents only when no Where it runs edit is mid-way.
  "sail.changed": [
    queryKeys.sailRunsAll,
    queryKeys.sailOrchestrateAll,
    queryKeys.sail,
    queryKeys.recurring,
    queryKeys.customAutomations,
  ],
  "notifications.changed": [queryKeys.notifications],
  "integrations.changed": [queryKeys.integrations],
  "suggestions.changed": [queryKeys.suggestions],
  // A machine was added, changed or removed, or its connection or install moved on: what a task on Any machine would
  // pick, what Sail settings say of it, and whether its provider report is live.
  "fleet.changed": [queryKeys.fleet, ["machinePick"], [...queryKeys.sail, "fleet"], queryKeys.machineProviders],
  "machineProviders.changed": [queryKeys.machineProviders, queryKeys.agentModels, ["providers", "mcpServers"]],
  "skills.changed": [queryKeys.skillLibrary, [...queryKeys.fleet, "skills"], ["skills"]],
  "boards.changed": [queryKeys.boards],
  // What a machine is ready for goes by the providers in use.
  "providers.changed": [queryKeys.agentModels, queryKeys.machineProviders, queryKeys.fleet],
  "time_zone.changed": [["stats"]],
};

/** Covered by no event's list above, but a reconnect may still have missed a change to them. */
const RECONNECT_EXTRA: ReadonlyArray<QueryKey> = [
  queryKeys.board,
  // Every task's detail: task.detail_changed names one.
  ["task"],
  queryKeys.sailScopeAll,
  // A board's time zone, and every setting written elsewhere.
  queryKeys.settings,
];

/** Drops keys another key in the list already covers as a prefix. */
function coveringKeys(keys: ReadonlyArray<QueryKey>): QueryKey[] {
  const covers = (prefix: QueryKey, key: QueryKey) =>
    prefix.length <= key.length && prefix.every((part, i) => part === key[i]);
  const unique = keys.filter((key, i) => keys.findIndex((other) => covers(other, key) && covers(key, other)) === i);
  return unique.filter((key) => !unique.some((other) => other !== key && covers(other, key)));
}

/** Every query an event keeps fresh, which a reconnect refetches whether the stream was down for a blink or longer. */
export const RECONNECT_REFETCHES: ReadonlyArray<QueryKey> = coveringKeys([
  ...RECONNECT_EXTRA,
  ...Object.values(EVENT_REFETCHES).flat(),
]);

/**
 * The board after an event. With no snapshot yet, the event can't be applied, and the snapshot in flight may have
 * been read before it: `missed` says to read the board again.
 */
export function boardAfterEvent(
  board: BoardSnapshot | undefined,
  event: BoardEvent,
): { board: BoardSnapshot | undefined; missed: boolean } {
  return board ? { board: applyBoardEvent(board, event), missed: false } : { board, missed: true };
}

/**
 * Reads the board again after an event came before its first snapshot. Invalidating alone isn't enough: a query with
 * no data yet joins the read in flight, which may have started before the event, so that read is cancelled first.
 */
export async function rereadMissedBoard(queryClient: QueryClient): Promise<void> {
  await queryClient.cancelQueries({ queryKey: queryKeys.board });
  void queryClient.invalidateQueries({ queryKey: queryKeys.board });
}

/** The stream closed: the board itself may be gone (deleted, archived), which only the boards list says. */
export async function refetchAfterStreamClosed(queryClient: QueryClient): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: queryKeys.boards });
}
