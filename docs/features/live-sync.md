# Live sync

Every open board updates within a second when anything changes, whether the change came from the UI, an
agent over MCP or a poller. The server pushes events over server-sent events, and the web app applies them
to its TanStack Query cache.

## How it works

### Server

- Services publish `BoardEvent`s on the in-process `EventBus` after each committed write
  ([architecture.md](../architecture.md#how-a-change-flows)). The T3 poller publishes
  `integrations.changed` itself when T3 Code's status changes.
- `GET /events` (`apps/server/src/sse.ts`) sends `event: ready` first, with the board's revision
  ([the first load](#the-first-load)), then each event as a default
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
| `sail.changed`    | Sail's pause and runs in flight | Replaces the board's `sail`. When the runs in flight changed, refetches the runs, Orchestrate, schedules and the open task's detail (why it isn't merging) and why it isn't starting; on a pause, or with the same runs (a switch was changed), also custom automations, project Sail switches and what adding boards does to Sail ([sail](sail.md)) |
| `notification.created` | the notification, `unread`, `popup` | Adds it to the inbox query, shows an OS pop-up where one belongs ([notifications](notifications.md)) |
| `notifications.changed` | `unread`                    | Invalidates the inbox query                         |
| `providers.changed`    | the whole `providers` list    | Patches the settings query's `providers`, refetches `/api/providers` and the model scans. Also sent when a check run behind a cached answer finds something new ([agent sessions](agent-sessions.md#providers-and-detection)) |
| `settings.changed`     | nothing                       | Invalidates the settings query: something shown in Settings was changed, in another window or on [another board of the server](boards.md#what-the-boards-share). And the open task's detail and why Sail isn't starting it: Auto-review is part of why it isn't merging |
| `time_zone.changed`    | the server's time zone     | Patches the settings query's `timeZone`, which every time shown goes by, and refetches Stats. Sent before the `sail.changed` of the same write ([Cortex](cortex.md#time-zone)) |
| `stats.changed`        | nothing                       | Refetches Stats: the machines asked when it opened have answered ([Stats](stats.md#commits)) |
| `fleet.changed`     | `onlyShown`, when all that changed is what the pages show of a machine, such as how far a check of its projects is | Refetches the machines, the picks and what else goes by them, [once for a burst](#web-app) ([Fleet](fleet.md#the-cortex-page)). Not sent for a machine that only checked in. With `onlyShown` Sail starts no pass |
| `board.reset`          | nothing                     | Invalidates every query: a restore replaced the whole board ([backup](backup.md#restoring)) |

Most settings, Sail and the skills are shared by every board of the server, so a change on one board sends
`settings.changed`, `providers.changed`, `sail.changed` or `skills.changed` on each of the others too.

`task.upserted` is always followed by `task.detail_changed`. Changes that only affect a task's detail send
`task.detail_changed` alone.

What is [set up](setup-guide.md#what-counts-as-set-up) (`/api/setup`) is refetched by the events of projects, machines,
their providers, devices, integrations, boards and Sail, except a `fleet.changed` with `onlyShown`. Nothing says that `gh`
was signed in, so coming back to the window reads it again too, which has the server look at `gh` while GitHub isn't reached.

A task that runs on a connected machine changes on the board like any other: an agent there calls the board through
its runner ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)), so those changes reach browsers as the same
`task.upserted` and `task.detail_changed`. The summary's `hold` says which machine the task runs on and since when the
board counts that machine as disconnected; a change in either is a `task.upserted` too.

### Web app

- `useBoardEvents` (`apps/web/src/state/queries.ts`), mounted once in `AppLayout`, opens the
  `EventSource` and applies events with `applyBoardEvent` (`state/boardReducer.ts`).
- Which queries each event refetches is one table, `EVENT_REFETCHES` in `state/liveSync.logic.ts`. `refetchesOf` leaves out
  what a `sail.changed` about runs can't have changed.
- **Only what changed is drawn again.** A changed task keeps its place in the board's list, and the cache compares
  projects and tasks by id (`shareBoard` in `boardReducer.ts`), so every other task stays the same object and its card
  isn't rendered. Anything on every card or lane, or always mounted, reads only its part of the board (`useBoardSelect`,
  `useBoardTask`, `useBoardProject`), never `useBoard()`, which renders on every change to any task.
- **Hidden pages** put most of this off: see [below](#hidden-pages).
- **Reconnect:** the hook opens a lost stream again itself, after [a short delay](#offline) and at once when the page is
  shown again, rather than leave it to the browser's `EventSource`, which waits 3 seconds. After an error response it also
  refetches the boards list, so a page whose board was deleted or archived shows it closed. On a
  `ready` after a reconnect, however short, it invalidates `RECONNECT_REFETCHES`: the board, the settings, every task
  query and every query an event refetches. After [going offline](#offline), or when the stream was last heard over 30
  seconds ago, it invalidates every query. There's no replay ([ADR 0005](../decisions/0005-sse-without-replay.md)).
- **Events during a read** (`followBoardReads`): a read of the board is never cancelled for an event, since under
  steady traffic it would never finish. A board event heard while the board is read, the first time or after a
  reconnect, may be older or newer than what the read returns, so once that read lands the board is read once more,
  one read for any number of events. Events that can't change the board (`eventChangesBoard`) don't count. An event
  with nothing read and no read under way asks for the board. A `board.reset` or a reconnect during the first read
  (`resync`) marks it the same way: invalidating a query with no data joins the read in flight, so without the mark the
  snapshot from before would land as fresh.
- **A burst of `fleet.changed`** (`gatherReads`): with many machines the event comes many times a second, and a request
  cancelled for the next one costs the server its whole work all the same. So the first event refetches at once, nothing on
  its way is cancelled, and all that come while a query is read, or in the second after it, lead to one more read of it. After a slow
  answer the rest before the next read is longer (four times what the read took, 10 seconds at most). Each query goes at its
  own pace: the machines' providers are asked of the machines, and one that doesn't answer holds back nothing else.
- **Who can manage Cortex** (`followDeviceReads`): what `devices.changed` refetches (the session, the devices and the
  boards) is read once more too, when that event or a reconnect came during its first read. The first `ready` also reads
  it again, as no event tells of a change between the page's first read and that connection. A device could else miss the
  permission it was just given, or keep showing the one it lost.
- **A task gone:** a `NOT_FOUND` for an open task wins over its cached detail, so the panel says it moved or was
  deleted instead of showing a task nothing can save.
- **Offline:** see [below](#offline).
- **Token:** EventSource can't send headers, so `eventsUrl()` adds `?token=` when one is set.

### The first load

The page asks for its tasks before its script has loaded, so the two arrive side by side:

1. The server writes the board's id into every page it serves (`<meta name="board">`, `http/webApp.ts`). It is empty for an
   address that is no board's, and from Vite at an address without a board, where everything below is skipped.
2. A small script in `index.html` asks for `/b/<id>/api/board` at once.
3. The first read of the board takes that answer (`takeEarlyBoard` in `lib/earlyBoard.ts`), once. When it failed, the board
   is read the usual way, which says why.

The stream opens only once the script runs, so a change in between would reach nobody. The bus counts what it publishes:
`/api/board` sends that count in a header (`BOARD_REVISION_HEADER`), taken before the read, and `ready` carries it
too. When the two differ, `followBoardReads` reads the board once more. The count starts with a random part, so a server that
restarted in between never matches.

### Hidden pages

A tab in the background, or the desktop window closed to the tray, does next to nothing (`state/hiddenPage.ts`). The
stream stays open, but events aren't put in the cache: `MissedEvents` (`state/missedEvents.logic.ts`) keeps the last one
about each task and project, and which queries they would have refetched, so hours of them take little room.

- **When the page is shown**, they go into the cache in one write and the queries are refetched, without cards sliding to
  their new columns. If the stream was lost meanwhile, everything is read again instead, as after any reconnect. After a
  `board.reset` that includes what no event covers, however short the gap was.
- **What still happens at once:** pop-ups, the badge's unread count, asks to manage Cortex and the board's name in the
  tab's title (`SHOWN_WHILE_HIDDEN` in `liveSync.logic.ts`). Something new a hidden page shows, or sends to the desktop
  shell, belongs in that list.
- **Something that waits for an event to go on**, such as saving a folder once its clone is done, says so with
  `followWhileHidden`, or it only goes on when the page is shown.
- **Something that goes by the board as it opens** and that a pop-up's click can ask for waits for `caughtUp()`: the click
  can come before the page counts as shown. "Start these tasks?" ticks what waits at that moment.
- **Clocks** (`useNow`) stop, and are right again as the page is shown. Use it for anything that ticks.

The page isn't unloaded after a while: text not yet saved (a note, a half-filled form) is only in the page, and so
are pop-ups and the badge.

To measure a hidden page, don't use Playwright's own page: it keeps every page visible. Drive the browser or the
[desktop sandbox](desktop.md#against-a-sandbox) over plain CDP.

### Offline

A board goes offline when it loses its server ([Cortex](cortex.md#in-the-web-app)), wherever that server runs.

`state/connection.logic.ts` has the phases: `opening` until the board was read or the first `ready` came, `live`,
`dropped` when the stream breaks, and `offline` once that has lasted 8 seconds, so a restart or a short gap shows
nothing: until then the board can be edited, and an edit that doesn't reach the server fails with an error. A stream
with no message for 60 seconds counts as broken (the server pings every 25), and so does the browser's `offline`
event, on which a new one is opened at once: a phone going from Wi-Fi to mobile data sends it too, and a server on this
computer needs no network, so whether that one opens within the 8 seconds decides.

**Only time on screen counts.** A phone cuts the connection of a page in the background, which says nothing of the server.
Hiding the page stops the wait. When it is shown again, a stream that broke, or was last heard over 30 seconds ago, is
opened again at once with a whole new wait; a healthy one is left alone. That goes by the clock, since a hidden page's
timers are slowed or stopped. A board that was offline already stays so until the next `ready`.

**The stream also drops while the server and the internet are fine.** Chromium closes its HTTP/2 connections whenever the
computer's network interfaces or addresses change, and Docker changes them each time a container or network starts or
stops. A burst of containers drops the stream every second or two, and can interrupt the next attempts as well. A host may
also end long requests: Railway does after 15 minutes. So several attempts have to fit in the 8 seconds:

| What happened                     | Next attempt                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| An open stream was lost           | After 500 ms, doubling to 2 s while streams keep lasting under half a second (`reopenDelay`) |
| An attempt failed                 | After 500 ms, then every second during the 8 seconds; after them doubling to 5 s (`reconnectDelay`)            |
| An attempt hangs without a `ready` | At once, after 3 seconds while another still fits in the wait, else after 10 (`connectTimeout`) |

The first row's delay grows so that a server that accepts streams and ends them at once isn't asked twice a second for
ever. Each reconnect cancels the reads the one before it started, so drops in a row don't pile them up.

A sandbox speaks HTTP/1.1, whose open streams Chromium leaves alone: to see these drops, put an HTTP/2 proxy in front of
it.

A page whose board never came shows its ordinary errors instead: there is no last board to keep. One whose board came
[before the stream opened](#the-first-load) goes offline like any other when the stream then can't open, with the 8 seconds
counted from the board at the earliest.

While offline (an [archived board](boards.md#the-web-app) is read-only in the same way, with a banner of its own):

- `OfflineBanner` shows above the board and the settings.
- The board is read-only. `EditingControls`, a disabled fieldset, goes around the controls that change something, not
  around a whole section, since nothing inside can undo it; dragging, the menus' items and the shortcuts ask
  `useReadOnly`. `api()` refuses every request that isn't a GET, which catches whatever they
  miss. A text being written stays open with what was typed.
- In Settings the header, with Close and the way back, and the list stay on. A page that is one form (Tasks, a project's
  sections, an editor) is switched off whole; Sail's automations and runs are mostly for reading, so there only the
  controls that change something are.
- A task that wasn't opened before says so instead of loading. Reading it could hang.
- What only reads goes on working: tasks already loaded, the plan's phases and notes, links and what
  copies them, filters, the search. Nothing is stored, so a reload needs the
  server.

The hook keeps trying, at once when the browser says it is online again or the page is shown. The next `ready` lifts the banner and
invalidates every query. Queries and mutations use `networkMode: "always"` (`state/queryDefaults.ts`), so the browser
saying it has no network holds neither back. A server on this computer still answers, so the board there goes on as
usual, and an edit isn't sent later, over what others changed meanwhile. A query that failed is read again when the
network returns.

### Mutations

A mutation doesn't write its result into the cache: the server's event brings the change. Errors become toasts, unless
the caller handles them. What the control shows until then depends on what it does:

| Kind of control                                                        | Until the server answers                                                     | Made with                                    |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------- |
| A switch, a choice in a menu, a number, a name, a dismissal            | Shows its new value at once and isn't greyed out. If it is refused it goes back, with a toast | `useAtOnce`, or the settings' own writes     |
| Something that starts, sends, merges, deletes, joins or can be refused | Shows that it is busy at once, and the result only when it is known           | `useApiMutation` and `busy` on its `Button`  |

Something started from a menu, a toast or the palette has no button left to be busy on: pass `doing` to its hook, and a
loading toast says it. A new row in a list (a plan step, a phase) shows as waiting where it will go, and stays there with
Try again and Remove if it is refused (`useAdding`; the rows live outside the list, so folding it loses none). With several buttons on one mutation, only the pressed one is busy; the others are disabled.
What says that something is done (a success toast, a hint that goes away) waits until it is, also when the control itself
moved at once. A form that is answered with another page (Sign out) is busy until that page is there (`stillHere`).

Never show as done what isn't. A security choice (what a machine may do, who can manage Cortex) may move at once, since
it goes back with a message when it is refused. A picked machine does so only while that just sets the machine: a pick
that hands a started task over is busy instead.

### Showing a change at once

`state/optimistic.ts` keeps what the server last said of a query (its copy) apart from the changes still being saved,
and the cache always holds one with the other on top. A hook says what it saves and where the change shows:

```ts
export const useRename = () =>
  useAtOnce<{ id: string; name: string }, void>("Couldn't rename it", () => ({
    save: ({ id, name }) => api(`/api/things/${id}`, { method: "PATCH", body: { name } }),
    shows: ({ id, name }) => [shownIn<Thing[]>(queryKeys.things, (list) => changeItem(list, id, (t) => ({ ...t, name })))],
    order: ({ id }) => id,
  }));
```

- **Two quick clicks end where the second one put it.** Changes with the same `order` reach the server one after
  another. Changes to something else don't wait.
- **An older answer can't take a change back.** The change is applied again to every answer that arrives while it is
  saved, and to a read that began before it was saved, a query's first one too. So `change` sets a value: it never
  toggles or counts.
- **A refused change takes back only itself**, to what the server says now rather than what was shown at the click. The
  query is then read again, as the answer may have been lost rather than the change.
- **Say everywhere it shows.** A task is in the board and in its own detail (`taskEdit`, `shownInTasks`), and a Sail
  switch in every scope below that follows it (`shownScopeEdits`). `shownChanges.logic.ts` has these, tested. What the
  server works out from a change (an epic's column, a new flag) comes with its answer.
- **News from the server goes under the changes.** Anything that patches one of these queries uses `patchServerCopy`
  rather than `setQueryData`.
- **A save that sends a whole list takes the edit, not the list.** It applies the edit to `serverCopyOf` as it is sent
  (`labelEditWrite`, `prReviewersEditWrite`, `checklistWrite`, and `scopeWrite` and `whereWrite` for an automation's
  config, the reviewers and People in it) and shows only that edit. A list built at the click would have the edits before
  it in it, so one that was refused would be saved with the next.
  - A copy that may be old, or isn't loaded, is read first: an archived task's list and panel are only kept current while
    they are open.
  - An edit that can't be made twice (take the second reviewer off, move a row) shows as what it was sent as from then on.
    A task's reviewers have no ids of their own, so its rows are given some while edits are being saved
    (`prReviewerRows`): the same model can be there twice, and a refused change can make two alike.
- **A change that depends on the data is worked out as it is sent** (`dependsOnData`). A row's switch in Where it runs
  can write a mode, other settings or nothing, given the board's switch and the row's others, so what is queued is what
  the user asked for (`WhereEdit`), not the writes it came to at the click. `shows` is asked again for every queued
  change of the same order as each is sent. Its `read` gives the data with only the changes before it, so a refused one
  is in none of them.
- **A change that takes several requests commits each one** as it is answered (`savedPart`). A later one can be refused,
  and the next change in the queue starts from what the earlier ones saved: every query they are in, not only the one
  they answered with.
- **Don't put the answer of an action in one of these queries** when it can be older than a change saved meanwhile (Run
  now and Propose on a checklist): invalidate the query and stay busy until it is read.
- **Moving a card is one of these** (`moveTaskWrite`). It shows inside `mutate`, so a dropped card renders in its new slot
  in the commit that ends the drag. Its place is worked out from the cards shown (`movePlacement`), and is the server's
  own once that answers.

Settings have a way of their own: every settings write (`useUpdateSettings`, and `useUpdateProviders`, saved views and keybindings
on top of it; `settingsWriteOptions` in `state/settingsWrites.ts`) patches the settings query in `onMutate`
with `applySettingsPatch`, which mirrors the server's merges (`operationModels` with null removing one,
`handoffMenus`, `modelTiers`, `notifications`). The writes share one mutation `scope`, so they reach the server
in order, and anything that puts a server copy in the cache (a write's reply, a refetch, `providers.changed`, `time_zone.changed`)
goes through `withPendingSettingsWrites`, which re-applies the writes still in flight, so an earlier reply
can't flash a later edit back. A failed write refetches the settings, which drops it and keeps the rest, and
shows a toast.

To try a control, add a delay to every request (in the browser's network panel, or `page.route` in Playwright) and click
it: nothing may wait for the delay without saying so.

### UI state

State that isn't server data lives in zustand stores in `state/ui.ts`: column collapse, appearance, pinned panel actions, the panel's section layout, the palette's last
project and the last project scope are persisted under `storageKey(...)`; dialogs and panel requests aren't. The board's filters
and its search live in the URL ([saved-views.md](saved-views.md#filters-are-url-params)).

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
| `apps/web/src/state/liveSync.logic.ts`   | What each event refetches, open and hidden (tested)              |
| `apps/web/src/state/hiddenPage.ts`, `missedEvents.logic.ts` | A hidden page, and the events it keeps for later (tested) |
| `apps/web/src/state/boardReducer.ts`     | `applyBoardEvent`, where a moved card lands, `shareBoard` (tested) |
| `apps/web/src/state/mutations.ts`        | Mutations                                                       |
| `apps/web/src/state/taskWrites.ts`       | Moving a task and editing its labels (tested)                   |
| `apps/web/src/state/optimistic.ts`, `useAtOnce.ts` | Showing a change before the server has it (tested)    |
| `apps/web/src/state/shownChanges.logic.ts` | What a change to a task, a project or a Sail switch shows (tested) |
| `apps/web/src/state/settingsWrites.ts`   | Optimistic, ordered settings writes (tested)                    |
| `apps/web/src/state/ui.ts`               | zustand UI stores                                               |
| `apps/server/src/http/webApp.ts`         | Serves the web app, with the board's id in its pages            |
| `apps/web/src/lib/earlyBoard.ts`         | The board `index.html` asked for (tested)                       |
| `apps/web/src/lib/api.ts`                | `api()` fetch wrapper, token capture, `eventsUrl()`             |
