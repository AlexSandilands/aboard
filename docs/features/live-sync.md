# Live sync

Every open board updates within a second when anything changes, whether the change came from the UI, an
agent over MCP or a poller. The server pushes events over server-sent events, and the web app applies them
to its TanStack Query cache.

## How it works

### Server

- Services publish `BoardEvent`s on the in-process `EventBus` after each committed write
  ([architecture.md](../architecture.md#how-a-change-flows)). The T3 poller publishes
  `integrations.changed` itself when T3 Code's status changes.
- `GET /events` (`apps/server/src/sse.ts`) sends `event: ready` first, then each event as a default
  `message` with JSON data, and `event: ping` after 25 seconds idle. Every client gets every event.

| Event                  | Carries                       | Client does                                         |
| ---------------------- | ----------------------------- | --------------------------------------------------- |
| `project.upserted`     | the project                   | Upserts it; an archived project drops its lane. Refetches Settings' archived projects |
| `project.deleted`      | `projectId`                   | Removes the lane and its tasks, refetches the archived projects |
| `task.upserted`        | the full `TaskSummary` (card) | Replaces the card; an archived task is removed      |
| `task.deleted`         | `taskId`                      | Removes the card, resets an open panel's query; sent when a task goes to the trash (a restore sends `task.upserted`) |
| `task.detail_changed`  | `taskId`                      | Invalidates that task's detail query                |
| `integrations.changed` | T3 Code status                | Patches the board's T3 status, invalidates the integrations query |
| `labels.colors_changed` | every label colour override  | Replaces the board's `labelColors`                  |
| `sail.changed`    | Sail's pause and runs in flight | Replaces the board's `sail`, refetches recurring rules, custom automations, project Sail switches, what adding boards does to Sail and the open task's detail (why it isn't merging) ([sail](sail.md)) |
| `notification.created` | the notification, `unread`, `popup` | Adds it to the inbox query, shows an OS pop-up where one belongs ([notifications](notifications.md)) |
| `notifications.changed` | `unread`                    | Invalidates the inbox query                         |
| `providers.changed`    | the whole `providers` list    | Patches the settings query's `providers`, refetches `/api/providers` and the model scans. Also sent when a check run behind a cached answer finds something new ([agent sessions](agent-sessions.md#providers-and-detection)) |
| `settings.changed`     | nothing                       | Invalidates the settings query: something shown in Settings was changed, in another window or on [another board of the server](boards.md#what-the-boards-share). And the open task's detail: Auto-review is part of why it isn't merging |
| `time_zone.changed`    | the server's time zone     | Patches the settings query's `timeZone`, which every time shown goes by, and refetches Stats. Sent before the `sail.changed` of the same write ([Cortex](cortex.md#time-zone)) |
| `fleet.changed`     | nothing                     | Invalidates Settings' machines query ([Fleet](fleet.md#the-cortex-page)) |
| `board.reset`          | nothing                     | Invalidates every query: a restore replaced the whole board ([backup](backup.md#restoring)) |

Most settings, Sail and the skills are shared by every board of the server, so a change on one board sends
`settings.changed`, `providers.changed`, `sail.changed` or `skills.changed` on each of the others too.

`task.upserted` is always followed by `task.detail_changed`. Changes that only affect a task's detail send
`task.detail_changed` alone.

A task that runs on a connected machine changes on the board like any other: an agent there calls the board through
its runner ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)), so those changes reach browsers as the same
`task.upserted` and `task.detail_changed`. The summary's `hold` says which machine the task runs on and since when the
board counts that machine as disconnected; a change in either is a `task.upserted` too.

### Web app

- `useBoardEvents` (`apps/web/src/state/queries.ts`), mounted once in `AppLayout`, opens the
  `EventSource` and applies events with `applyBoardEvent` (`state/boardReducer.ts`).
- Which queries each event refetches is one table, `EVENT_REFETCHES` in `state/liveSync.logic.ts`.
- **Reconnect:** EventSource retries by itself; if it gives up, the hook reconnects with backoff (500 ms
  doubling to 5 s) and refetches the boards list, so a page whose board was deleted or archived shows it closed. On a
  `ready` after a reconnect, however short, it invalidates `RECONNECT_REFETCHES`: the board, the settings, every task
  query and every query an event refetches. There's no replay ([ADR 0005](../decisions/0005-sse-without-replay.md)).
- **Events during a read** (`followBoardReads`): a read of the board is never cancelled for an event, since under
  steady traffic it would never finish. A board event heard while the board is read, the first time or after a
  reconnect, may be older or newer than what the read returns, so once that read lands the board is read once more,
  one read for any number of events. Events that can't change the board (`eventChangesBoard`) don't count. An event
  with nothing read and no read under way asks for the board. A `board.reset` or a reconnect during the first read
  (`resync`) marks it the same way: invalidating a query with no data joins the read in flight, so without the mark the
  snapshot from before would land as fresh.
- **Who can manage Cortex** (`followDeviceReads`): what `devices.changed` refetches (the session, the devices and the
  boards) is read once more too, when that event or a reconnect came during its first read. The first `ready` also reads
  it again, as no event tells of a change between the page's first read and that connection. A device could else miss the
  permission it was just given, or keep showing the one it lost.
- **A task gone:** a `NOT_FOUND` for an open task wins over its cached detail, so the panel says it moved or was
  deleted instead of showing a task nothing can save.
- **Offline:** see [below](#offline).
- **Token:** EventSource can't send headers, so `eventsUrl()` adds `?token=` when one is set.

### Offline

A board goes offline when it loses its server ([Cortex](cortex.md#in-the-web-app)), wherever that server runs.

`state/connection.logic.ts` has the phases: `opening` until the first `ready`, `live`, `dropped` when the stream breaks, and
`offline` once that has lasted 4 seconds, so a restart or a short gap shows nothing. A stream with no message for 60
seconds counts as broken (the server pings every 25), and so does the browser's `offline` event. A page that never got
its first `ready` shows its ordinary errors instead: there is no last board to keep.

While offline (an [archived board](boards.md#the-web-app) is read-only in the same way, with a banner of its own):

- `OfflineBanner` shows above the board and the settings.
- The board is read-only. `EditingControls`, a disabled fieldset, goes around the controls that change something, not
  around a whole section, since nothing inside can undo it; dragging, the menus' items and the shortcuts ask
  `useReadOnly`. `api()` refuses every request that isn't a GET, which catches whatever they
  miss. A text being written stays open with what was typed.
- In Settings the header, with Close and the way back, and the list stay on. A page that is one form (Tasks, a project's
  sections, an editor) is switched off whole; Sail's automations and runs are mostly for reading, so there only the
  controls that change something are.
- A task that wasn't opened before says so instead of loading. The browser may not even ask for it: without a network
  TanStack Query holds a query back.
- What only reads goes on working: tasks already loaded, the plan's phases and notes, links and what
  copies them, filters, the search. Nothing is stored, so a reload needs the
  server.

The hook keeps trying, at once when the browser says it is online again. The next `ready` lifts the banner and
invalidates every query. Edits aren't queued: mutations use `networkMode: "always"`, since TanStack Query would
otherwise hold one back and send it later, over what others changed meanwhile.

### Mutations

The hooks in `state/mutations.ts` don't write their results into the cache: the server's event brings
the change. Errors become toasts, unless the caller handles them. Two exceptions write the response: settings
writes (below), and `useSetLabelColor` replaces the board's `labelColors`.

Edits the user should see at once are applied to the cache before the request:

- **Moving a card:** `useMoveTask` applies the move (`optimisticMove`) so a drag never snaps back while
  the request is in flight. On failure it rolls back only if the card is still where the optimistic move
  put it (`rollbackMove`), so a newer event isn't undone.
- **Lanes:** collapsing and reordering projects patch the board (`Board.tsx`, `ProjectsSection.tsx`).
- **Task detail:** step and phase edits (`usePlanActions.ts`) and removing a link (`LinksSection.tsx`)
  patch the open task's detail.
- **Label colours:** `useSetLabelColor` patches `labelColors` before the request and refetches the board
  on error.
- **Settings:** every settings write (`useUpdateSettings`, and `useUpdateProviders`, saved views and keybindings
  on top of it; `settingsWriteOptions` in `state/settingsWrites.ts`) patches the settings query in `onMutate`
  with `applySettingsPatch`, which mirrors the server's merges (`operationModels` with null removing one,
  `handoffMenus`, `modelTiers`, `notifications`). The writes share one mutation `scope`, so they reach the server
  in order, and anything that puts a server copy in the cache (a write's reply, a refetch, `providers.changed`, `time_zone.changed`)
  goes through `withPendingSettingsWrites`, which re-applies the writes still in flight, so an earlier reply
  can't flash a later edit back. A failed write refetches the settings, which drops it and keeps the rest, and
  shows a toast.

Apart from the card move, label colours and settings, these are patched by the caller and refetch the query
on error. Follow the same pattern for new edits that must feel instant.

Label edits send the whole list, so `useSetTaskLabels` puts every call for a task in one mutation
`scope`: they reach the server in order, and an earlier list can't overwrite a later one. The Labels
section shows the intended list while edits are in flight.

### UI state

State that isn't server data lives in zustand stores in `state/ui.ts`: board filters (not the search),
column collapse, appearance, pinned panel actions, the panel's section layout, the palette's last
project and the last project scope are persisted under `storageKey(...)`; dialogs and panel requests aren't. The label and project
filters live in the URL (`?labels=`, `?project=`). See [board-layout.md](board-layout.md).

## Decisions

- **Whole cards, not field patches.** `task.upserted` carries the full summary, so the reducer replaces
  rather than merges and can't get a card half right.
- **Detail is refetched, not pushed.** Detail (plan, events, reviews) is larger and only needed for the
  open panel, so the event only says it changed.

## Code map

| File                                     | What it does                                                    |
| ---------------------------------------- | --------------------------------------------------------------- |
| `apps/server/src/bus.ts`                 | `EventBus`                                                      |
| `apps/server/src/services/core.ts`       | `write` and `flush`: which events a write produces              |
| `apps/server/src/sse.ts`                 | `GET /events`                                                   |
| `packages/contracts/src/schemas.ts`      | `BoardEvent`, `TaskSummary`                                     |
| `apps/web/src/state/queries.ts`          | Queries and `useBoardEvents`                                    |
| `apps/web/src/state/connection.logic.ts`, `connection.ts` | The connection's phases (tested), `useReadOnly`, `useOffline`   |
| `apps/web/src/components/layout/OfflineBanner.tsx` | The banner and `EditingControls`                      |
| `apps/web/src/state/boardReducer.ts`     | `applyBoardEvent`, optimistic moves and rollback (tested)       |
| `apps/web/src/state/mutations.ts`        | Mutations, `useMoveTask`, `useSetLabelColor`                    |
| `apps/web/src/state/settingsWrites.ts`   | Optimistic, ordered settings writes (tested)                    |
| `apps/web/src/state/ui.ts`               | zustand UI stores                                               |
| `apps/web/src/lib/api.ts`                | `api()` fetch wrapper, token capture, `eventsUrl()`             |
