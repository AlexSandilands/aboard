import type { BoardEvent, SailStatus } from "@repo/contracts";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { eventChangesBoard } from "./boardReducer";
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
    queryKeys.descriptionSearchAll,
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
  // One may have been archived, restored or deleted, in any window.
  "project.upserted": [queryKeys.archivedProjects, queryKeys.setup],
  "project.deleted": [queryKeys.archivedProjects, queryKeys.setup],
  // Also sent when a switch or config changes, so another window's edit refreshes the scopes. An edit of this window's
  // that is several writes keeps showing whole meanwhile (optimistic.ts).
  "sail.changed": [
    queryKeys.sailRunsAll,
    queryKeys.sailOrchestrateAll,
    queryKeys.sail,
    queryKeys.sailScopeAll,
    queryKeys.recurring,
    queryKeys.customAutomations,
    // What an open window that adds boards says they do to Sail.
    queryKeys.boardFiles,
    queryKeys.setup,
    // Why an open task's pull request isn't merging, or Sail isn't starting it, follows Sail's switches and runs.
    ["task"],
    queryKeys.notStartingAll,
  ],
  "notifications.changed": [queryKeys.notifications],
  "integrations.changed": [queryKeys.integrations, queryKeys.setup],
  "suggestions.changed": [queryKeys.suggestions],
  // A machine was added, changed or removed, or its connection or install moved on: what a task on Any machine would
  // pick, what Sail settings say of it, and whether its provider report is live.
  "fleet.changed": [
    queryKeys.fleet,
    queryKeys.machinePickAll,
    queryKeys.notStartingAll,
    [...queryKeys.sail, "fleet"],
    queryKeys.machineProviders,
    queryKeys.setup,
  ],
  // Each provider's board access is read out of the same report.
  "machineProviders.changed": [
    queryKeys.machineProviders,
    [...queryKeys.fleet, "board-access"],
    queryKeys.agentModels,
    queryKeys.setup,
  ],
  "skills.changed": [queryKeys.skillLibrary, [...queryKeys.fleet, "skills"], ["skills"]],
  // An automation's line, and what an agent asks for on one, name the other boards whose projects have it on themselves,
  // those that aren't archived.
  // Boards that come or go bring their switches or take them along.
  "boards.changed": [
    queryKeys.boards,
    queryKeys.sail,
    queryKeys.customAutomations,
    queryKeys.boardFiles,
    queryKeys.setup,
  ],
  // One signed in or out, was renamed, asks to manage Cortex or was answered: this one may be allowed now, or not any more.
  "devices.changed": [queryKeys.session, [...queryKeys.fleet, "devices"], queryKeys.boards, queryKeys.setup],
  // What a machine is ready for goes by the providers in use.
  "providers.changed": [
    queryKeys.agentModels,
    queryKeys.machineProviders,
    queryKeys.fleet,
    queryKeys.notStartingAll,
    queryKeys.setup,
  ],
  // Written in another window, or on another board of the server: most settings are one for all of them.
  // Auto-review decides whether an open task's review is still going, and so why it isn't merging.
  // Check for new versions is one of them, and switching it on asks at once.
  "settings.changed": [queryKeys.settings, ["task"], queryKeys.notStartingAll, queryKeys.cortexUpdate],
  "time_zone.changed": [["stats"]],
  "stats.changed": [["stats"]],
};

/**
 * What a run that was queued, started or ended changes of the above. The switches and the custom automations only
 * change with a write of their own, whose event names the same runs as the one before it.
 */
const SAIL_RUN_REFETCHES: ReadonlyArray<QueryKey> = [
  queryKeys.sailRunsAll,
  queryKeys.sailOrchestrateAll,
  queryKeys.sail,
  // A schedule's next time goes by whether its last one ran.
  queryKeys.recurring,
  ["task"],
  queryKeys.notStartingAll,
];

/** The runs in flight and how far they are. The rest of a run also changes without a Sail event: its task joins an epic. */
const runsOf = (sail: SailStatus): string =>
  sail.active
    .map((run) => `${run.id}:${run.status}`)
    .toSorted()
    .join();

/** The queries to refetch for an event. `sailBefore` is Sail's status until then, null when others may have come between. */
export function refetchesOf(event: BoardEvent, sailBefore: SailStatus | null): ReadonlyArray<QueryKey> {
  if (event.type === "sail.changed" && sailBefore && sailBefore.paused === event.sail.paused) {
    if (runsOf(sailBefore) !== runsOf(event.sail)) return SAIL_RUN_REFETCHES;
  }
  const keys = EVENT_REFETCHES[event.type] ?? [];
  // A machine's percentage or steps moved on, which sets nothing up.
  return event.type === "fleet.changed" && event.onlyShown ? keys.filter((key) => key !== queryKeys.setup) : keys;
}

/**
 * What a hidden page still shows, so what an event refetches at once there too: the badge's unread count and asks to
 * manage Cortex, and the board's name in the tab's title.
 */
export const SHOWN_WHILE_HIDDEN: ReadonlyArray<QueryKey> = [
  queryKeys.notifications,
  queryKeys.session,
  queryKeys.boards,
];

/** The part of an event's refetches a hidden page can't put off. */
export const refetchesWhileHidden = (event: BoardEvent): ReadonlyArray<QueryKey> =>
  event.type === "board.reset"
    ? SHOWN_WHILE_HIDDEN
    : (EVENT_REFETCHES[event.type] ?? []).filter((key) => SHOWN_WHILE_HIDDEN.includes(key));

/** Covered by no event's list above, but a reconnect may still have missed a change to them. */
const RECONNECT_EXTRA: ReadonlyArray<QueryKey> = [
  queryKeys.board,
  // Every task's detail: task.detail_changed names one.
  ["task"],
];

/** Drops keys another key in the list already covers as a prefix. */
export function coveringKeys(keys: ReadonlyArray<QueryKey>): QueryKey[] {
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
 * Keeps the board snapshot in step with the events heard while it is read. A read is never cancelled: under steady
 * traffic a cancelled read never finishes. Instead a board event heard during a read, which that read may have been
 * answered before, marks it, and once it lands the board is read once more (one read for any number of events). An event
 * with nothing read and no read under way asks for the board. Events that can't change the board are left out; a reset
 * or a reconnect is `resync`.
 *
 * The first read may have been answered long before the stream opened: the page asks for the board before its script
 * runs. `connected` takes the revision the stream opened at. `earlyRevision` is the one that read has, null without one,
 * and when they differ the board changed in between, so it is read once more.
 */
export function followBoardReads(
  queryClient: QueryClient,
  earlyRevision: () => string | null = () => null,
): {
  connected(revision: string | null): void;
  heard(event: BoardEvent): void;
  resync(): void;
  stop(): void;
} {
  const key = JSON.stringify(queryKeys.board);
  let missed = false;
  /** What the stream opened at, while the early read hasn't been compared with it. */
  let openedAt: { revision: string | null } | null = null;
  const outdated = (): boolean => {
    const early = earlyRevision();
    const opened = openedAt;
    openedAt = null;
    return opened !== null && early !== null && early !== opened.revision;
  };
  const reread = () => void queryClient.invalidateQueries({ queryKey: queryKeys.board });
  const stop = queryClient.getQueryCache().subscribe((change) => {
    if (change.type !== "updated" || change.query.queryHash !== key) return;
    if (change.query.state.fetchStatus !== "idle") return;
    if (change.query.state.data !== undefined && outdated()) missed = true;
    if (!missed) return;
    missed = false;
    // A read that failed is the query's to retry; one that landed, or was called off, may be older than the events.
    if (change.action.type !== "error") reread();
  });
  /**
   * The whole board may have changed (a reset, a reconnect), which its caller invalidates. A first read under way has
   * no data, so invalidating joins it rather than reading again: it is marked for the read after it. A refetch of a
   * loaded board is cancelled by that invalidation and starts anew, which is new enough.
   */
  const resync = () => {
    const state = queryClient.getQueryState(queryKeys.board);
    if (state?.fetchStatus === "fetching" && state.data === undefined) missed = true;
  };
  return {
    connected(revision) {
      openedAt = { revision };
      const state = queryClient.getQueryState(queryKeys.board);
      if (state?.fetchStatus !== "fetching" && state?.data !== undefined && outdated()) reread();
    },
    resync,
    heard(event) {
      if (event.type === "board.reset") return resync();
      if (!eventChangesBoard(event)) return;
      const state = queryClient.getQueryState(queryKeys.board);
      if (state?.fetchStatus === "fetching") missed = true;
      else if (state?.data === undefined) reread();
    },
    stop,
  };
}

/** The least time from one read of a query the machines' events change to the next. */
const GATHER_MS = 1_000;
/** And how many times as long as the last one took: a server that is slow to answer is asked less often. */
const GATHER_TIMES = 4;
/** An answer isn't waited for longer than this, nor is the next read put off longer. */
const GATHER_MAX_MS = 10_000;

/**
 * Reads what `fleet.changed` names, each query once at a time. With many machines the event comes many times a second
 * (they all come back after an update, say), and a request cancelled for the next one costs the server its whole work all
 * the same. So the first event is acted on at once, and those that come while a query is read, or in the moment after,
 * lead to one more read of it for all of them. Each query goes at its own pace: what each machine's providers can do is
 * asked of the machines, and one that doesn't answer mustn't hold back what the server knows by itself. One for a page,
 * whoever asks (`gatheredReads`).
 */
export function gatherReads(queryClient: QueryClient): (keys: ReadonlyArray<QueryKey>) => void {
  const cache = queryClient.getQueryCache();
  let asked: QueryKey[] = [];
  /** The queries being read or resting after it, by hash, and whether one was asked for again meanwhile. */
  const going = new Map<string, { again: boolean }>();
  const readQuery = async (hash: string, queryKey: QueryKey): Promise<void> => {
    const query = { again: true };
    going.set(hash, query);
    while (query.again) {
      const from = Date.now();
      // One that is being read already may have been answered before the event: its read is left to finish, and it is
      // read once more after it.
      query.again = cache.get(hash)?.state.fetchStatus === "fetching";
      const read = queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
      await Promise.race([read, later(GATHER_MAX_MS)]);
      await later(Math.min(GATHER_MAX_MS, Math.max(GATHER_MS, (Date.now() - from) * GATHER_TIMES)));
    }
    going.delete(hash);
  };
  const readAsked = () => {
    const keys = coveringKeys(asked);
    asked = [];
    for (const { queryHash, queryKey } of keys.flatMap((key) => cache.findAll({ queryKey: key }))) {
      const query = going.get(queryHash);
      if (query) query.again = true;
      else void readQuery(queryHash, queryKey);
    }
  };
  return (keys) => {
    // What is asked for in the same moment, by two parts of a card or by many cards, is one read.
    if (asked.length === 0) queueMicrotask(readAsked);
    asked.push(...keys);
  };
}

const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const gathered = new WeakMap<QueryClient, ReturnType<typeof gatherReads>>();

/** The page's one `gatherReads`. */
export function gatheredReads(queryClient: QueryClient): ReturnType<typeof gatherReads> {
  const there = gathered.get(queryClient) ?? gatherReads(queryClient);
  gathered.set(queryClient, there);
  return there;
}

/**
 * Reads what `devices.changed` refetches once more when that was missed during its first read. Invalidating a query that
 * has no data yet joins the read under way, whose answer may be from before the change, and these never go stale: a
 * device would stay without the permission it was just given, or keep showing the one it lost. `missed` is for the event
 * and for a reconnect, before their caller invalidates. `connected` is for the first connection, and invalidates by
 * itself: what was read before the stream was open may be from before a change that no event will tell of.
 */
export function followDeviceReads(queryClient: QueryClient): { missed(): void; connected(): void; stop(): void } {
  const cache = queryClient.getQueryCache();
  const keys = EVENT_REFETCHES["devices.changed"] ?? [];
  const older = new Set<string>();
  const stop = cache.subscribe(({ type, query }) => {
    if (type === "removed") older.delete(query.queryHash);
    if (type !== "updated" || query.state.fetchStatus !== "idle" || !older.delete(query.queryHash)) return;
    // One that failed says so itself, and the next try is new enough.
    if (query.state.status !== "error") {
      void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
    }
  });
  const missed = () => {
    for (const queryKey of keys) {
      for (const { queryHash, state } of cache.findAll({ queryKey })) {
        if (state.fetchStatus === "fetching" && state.data === undefined) older.add(queryHash);
      }
    }
  };
  return {
    missed,
    connected() {
      missed();
      for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
    },
    stop,
  };
}

/** Calls `then` once the board has been read, at once when it has. Returns what stops waiting. */
export function whenBoardRead(queryClient: QueryClient, then: () => void): () => void {
  const read = () => queryClient.getQueryData(queryKeys.board) !== undefined;
  if (read()) {
    then();
    return () => {};
  }
  const stop = queryClient.getQueryCache().subscribe(() => {
    if (!read()) return;
    stop();
    then();
  });
  return stop;
}

/** The stream closed: the board itself may be gone (deleted, archived), which only the boards list says. */
export async function refetchAfterStreamClosed(queryClient: QueryClient): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: queryKeys.boards });
}
