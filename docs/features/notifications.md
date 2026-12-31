# Notifications

Board task: #81.

The board used to have only **Needs attention**, which you see if you are looking at the board. Notifications
tell you when something changes that needs you: an inbox behind a bell in the header, OS pop-ups from the
desktop app (or the browser), and an unread count on the taskbar, the tray and the browser tab. The server
decides what is worth telling you and says it once per state change; the web app only shows it.

User-facing: [guide/notifications.md](../guide/notifications.md).

## How it works

### What produces a notification

Each producer calls `notifications.notify()` (`apps/server/src/services/notifications.ts`) from inside the
write that made the change, so the change and its notification commit together.

| Kind                                                                | Produced when                                                                                                                                                                                                                                                                                                                                                                                                               | Dedupe key                                                                                                 |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `thread_waiting`                                                    | A linked T3 thread moves into `input` or `approval` (or from one to the other). A thread several tasks share (a bulk planning session) notifies once: the body is the thread's title, then the first three open tasks linked to it (and "+N more"), and `taskId` is the first of them. If that task finishes while another linked one is still open, the notice moves to that one instead of being read                     | `thread:<environmentId>:<threadId>:<status>:<lastActivityAt>`                                              |
| `session_waiting`                                                   | A linked agent session (only agy says so: [agent-sessions](agent-sessions.md#live-status)) moves into `input` or `approval`, or waits again on a newer step. A session several tasks share notifies once, its body the session's label (else its title, else "Antigravity session"), then the first three open tasks linked to it                                                                                           | `session:<harness>:<sessionId>:<status>:<lastActivityAt>`                                                  |
| `pr_checks_failing`                                                 | An open or draft PR's checks become `failing`, or fail again on a new head                                                                                                                                                                                                                                                                                                                                                  | `checks:<linkId>:<headOid>`                                                                                |
| `pr_changes_requested`                                              | An open or draft PR's review decision becomes `changes_requested`                                                                                                                                                                                                                                                                                                                                                           | `changes:<linkId>:<updatedAt>`                                                                             |
| `review_finished` ("Review needs you")                              | A local review loop ends without a clean result: a round is submitted with blocking or major findings open at the round limit (Stuck), or a round is set `failed` or `stalled` (`reviews.notifyIfUnresolved`). Not for every submitted round. Opening a round, or a new outcome for one, reads the task's earlier ones                                                                                                      | `review:<roundId>:<state>`                                                                                 |
| `sail_failed`                                                  | A real Sail run fails, or ends flagged `needsAttention` (it gave up or needs you); also runs a restart stranded, except a Review PRs or Fix PRs run it retries                                                                                                                                                                                                                                                         | `sail:<runId>`                                                                                        |
| `agent_request`                                                     | An agent calls `request_attention` on a task (`services/attention.ts`)                                                                                                                                                                                                                                                                                                                                                      | `request:<taskId>:<requestedAt>`                                                                           |
| `thread_waited` ("A thread or session has waited on me for 30 min") | A task's T3 thread, or an agent session linked to it, has been in `input` or `approval` for 30 minutes (by its snapshot's `lastActivityAt`), found by the reminders below; not a follow-up thread, nor one whose flag was dismissed                                                                                                                                                                                         | `waiting:<linkId>:<lastActivityAt>`                                                                        |
| `task_quiet` ("In Progress work is quiet for 24 h")                 | An In Progress task, not manual and not an epic, has had no activity by anyone but Sail for 24 hours (the move into In Progress counts as activity)                                                                                                                                                                                                                                                                    | `stale:<taskId>:<lastActivityAt>`                                                                          |
| `task_unblocked` ("A task's last blocker finished")                 | The last unfinished blocker of a task reached Done (or was closed) in the last 24 hours; a partially unblocked task waits                                                                                                                                                                                                                                                                                                   | `unblock:<taskId>:<latest blocker statusChangedAt>`                                                        |
| `start_request` | Planned tasks with Sail on wait for the owner's yes ([approval](cortex.md#approval)): one for all of them, 30 seconds after the last of them changed (its project's machine or a machine's trust included), found by the reminders pass (`sendStartRequest`); not those of an archived project; task-less, opens **Start these tasks?** | `start_request:` and a hash of each waiting task with its version |
| `yes_passed_on` | An agent on a machine recorded the owner's yes with `approve_task` ([a yes passed on](cortex.md#a-yes-passed-on)): one for each call that approved something, naming the agent, its machine and the tasks. Or it changed a setting with one ([a yes said in chat](cli.md#a-yes-said-in-chat)): one for each change, which starts with the `history <id>` that has the values before and after in full, and then has them in short, which opens the machines' settings. On the task when it is one; for several, task-less, it keeps them all (`tasks`) and opens a window that lists each with how to stop it | `yes_passed_on:` and a random id |
| `sail_notice`                                                  | Anything else an automation sends through `notify()`                                                                                                                                                                                                                                                                                                                             | the caller's                                                                               |
| `suggestion`                                                        | An agent suggests a change to a prompt or skill ([suggestions](suggestions.md)); task-less, opens Settings › Skills › Suggested changes from the inbox                                                                                                                                                                                                                                                                                     | `suggestion:<id>`                                                                                          |
| `automation_draft`                                                  | An agent writes a custom automation, which waits switched off, or proposes a change to one (`draft_automation`, [Cortex](cortex.md#automations-agents-write)); task-less, opens Needs you in Settings › Automations, where the owner says yes                                                                                                                                                                     | `automation_request:<id>:<time>`, the older ones resolved                                                   |
| `pr_ready`                                                          | Review PRs found another person's PR clean, but the approval gate (or its Approve switch being off) leaves the approval to the user ([sail](sail.md#other-peoples-prs)); task-less, opens Settings › Automations › Needs you                                                                                                                                                                                        | `pr-ready:<host>/<repo>#<n>:<head>`, marked read once the PR leaves Needs you                              |
| `backup_notice`                                                     | The backup to GitHub hasn't worked for a day, or was held that long ([backup](backup.md#the-backup-to-github)): in every board's inbox that isn't archived, once. Also: backups that GitHub doesn't have were kept as the clone went, on the default board; Cortex moved to another host ([server moves](server-moves.md)). Task-less, opens Settings › Backups | `backup_notice:failing:<since>`, marked read once a backup works or GitHub is disconnected; `backup_notice:kept:<folder>:<at>`; `server-move:<moveId>` |
| `cortex_update` | An update of Cortex [failed or went back](cortex.md#cortex-updating-itself), with why: in the default board's inbox, once. Opens Updates on the Cortex page |

**Reminders** are the three kinds above that nothing changes to produce: `sendReminders` (`sail/reminders.ts`) looks
for them on the Sail engine's pass (every minute and after board events), before the Pause Sail check, so they
are never held back by it. Each runs only while its switch
is on, in every project (it has no Sail scope), and adds a note under the actor `sail` ("Stale: no activity
for 26h", "Thread waiting for input for 45m", "Unblocked: #12 finished") when the notification was new. Those notes
aren't activity, or the note would end the quiet period it reports. A reminder is skipped when a notification with its
dedupe key exists, or when the retired automation has a run under that key (its notices were `sail_notice`, off by
default, so they may never have been stored), so an upgrade doesn't repeat what was already reported. The key lives in
the notification, which is pruned after 30 days: a task left quiet, or a thread left waiting, longer than that is
reminded of once more, with another note, each month. After the board boots or wakes, a task that runs on a machine is
skipped until a round with that machine has gone through since (or the machine has stayed out of reach for two minutes),
so a night's work there isn't taken for quiet ([Fleet](fleet.md#after-a-wake)). They were the Remind me about stuck tasks
(`unstick`) and Unblock dependents (`unblock_dependents`) automations, with the same detection and dedupe keys. One thing
is gone: a quiet task no longer gets a "Stale" reason on its card and in the sidebar's Needs attention list, because
that came from the automation's run, and a reminder records none; the inbox notice is the signal now; the
two keys stay in `RETIRED_AUTOMATION_TITLES` so their old runs show a plain name. `board_logbook` and the stats read
the stalls from these notifications as well as from those old runs. Migration `047_reminder_notifications` set the three switches they had then: each of the two automations' effective state somewhere (the project's mode, else the board's, or an
unarchived epic with it On) became the setting, and an install with no projects or Sail settings keeps the defaults
(on, on, and off for `task_unblocked`).

**Tasks that wait to start** are looked for on the same pass, whatever project they are in. The key lists what waits, so
nothing else is stored: a new notification is sent only when a waiting task isn't in the newest one's key, that is when one
was flagged or changed since. Approving some of a batch therefore sends none, and a restart repeats none. A task that stops
waiting is taken out of the key (`rekey`), so one that is turned off and flagged again is told of again. The pass asks the
engine to wake it when the 30 seconds are over (`wakeAt`), so it doesn't wait for the next minute. It adds no note to the
tasks.

**On a connected machine.** A task that runs on a machine notifies on the board like any other: an agent's
`request_attention` there is a call to the board, the task's Sail runs are the board's, and the board polls its PRs
([Fleet](fleet.md#tasks-on-a-machine-of-cortex)). So each reaches the inbox by the board's switches.

The thread and PR producers sit in `links.setSnapshot`, the call both pollers make, and compare the new
snapshot with the stored one. **A link seen for the first time never notifies**: whatever state it was linked
in, you already know. Dry runs never notify.

### Clearing what is resolved

A notification is marked read (and `notifications.changed` sent) when its cause is over. The inbox is a list of
things to act on, so an answered one shouldn't wait for a click. `notifications.resolve()` does it, from the
producer's own write:

| Kind                   | Read when                                                                                                                                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thread_waiting`       | The thread's next snapshot is not `input` or `approval`, or it is archived                                                                                                                                                                                                                        |
| `session_waiting`      | The session's next snapshot is not `input` or `approval`, its flag is dismissed, or one of its tasks is opened                                                                                                                                                                                    |
| `thread_waited`        | The thread stops waiting (`links.setSnapshot`, by the key prefix `waiting:<threadLinkId>:`), as for `thread_waiting`                                                                                                                                                                              |
| `task_quiet`           | Someone but `sail` logs activity on the task (a note or any `logbook_entries` row: `endQuietNotice`, called from `fx.log` and `addNote`)                                                                                                                                                         |
| `start_request` | No task waits any more, or a newer one took its place (`sendStartRequest`) |
| `pr_checks_failing`    | The next snapshot's checks are not failing (a later head passes), or the PR is merged or closed                                                                                                                                                                                                   |
| `pr_changes_requested` | The decision is no longer `changes_requested`, or the PR is merged or closed                                                                                                                                                                                                                      |
| `agent_request`        | The request is cleared or dismissed                                                                                                                                                                                                                                                               |
| A dismissed flag's     | The user [dismisses the flag](task-lifecycle.md#dismissing-flags) on the task: the PR's checks and changes notifications, the thread's, the task's `review_finished` or `sail_failed`                                                                                                        |
| Any of a task's        | The task is Done or archived: `core.write` does it once for every task a write moved, closed or archived (the `status_changed`, `closed` and `archived` log entries), whichever route got it there. A task notified in that same write is skipped, and a later touch of a Done task reads nothing |

Matching uses the dedupe key's prefix (`thread:<environmentId>:<threadId>:`, `checks:<linkId>:`, `changes:<linkId>:`) or task and
kind. A resolved row (read or not) keeps a key of its own, so the same state arising again (a CI re-run failing again, a reopened
round failing again) notifies again. A new failing head reads the older head's notification before its own is made. A notification that was already read is untouched.

`notify()` returns null, and nothing is stored, when the kind's switch is off or the dedupe key already has a
row (`dedupe_key` is unique). A key is free again once its row is pruned. An unresolved `start_request` isn't pruned
(`KEPT_WHILE_OPEN`), only hidden like the rest: its key is all that says which tasks the user was told of.

### The inbox

`notifications` (`014_notifications.sql`): kind, optional task (cascade delete), title (the headline), body
(the task as `#42 Title`, then detail), the tasks of one about several (`tasks`, `123_notification_tasks.sql`), dedupe key,
`created_at`, `read_at`. Rows older than 30 days are
pruned on the next `notify()`, and reads ignore them meanwhile. The list also leaves out rows **read** more than
7 days ago (`READ_VISIBLE_DAYS`): they show dimmed until then; unread ones stay until pruned. The table is history only: **not in backups**
and not over MCP, so agents can't read or clear it.

REST (`http/routes/notifications.ts`):

| Route                                 | Does                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------- |
| `GET /api/notifications?kind=&limit=` | Newest first (default 100, max 200) and `unread`, counted over all of them |
| `POST /api/notifications/:id/read`    | Marks one read                                                             |
| `POST /api/notifications/read-all`    | Marks every one read; returns the list                                     |
| `POST /api/notifications/read`        | Body `{ taskId }`: marks that task's unread ones read; returns the list    |

### Events and delivery

`notification.created` carries the notification, and the new `unread` count. `notifications.changed` carries `unread` after notifications
are read, or removed with their task. See [live sync](live-sync.md).

Opening a task's panel, by any route, marks that task's unread notifications read (`AppLayout`, via
`POST /api/notifications/read`), so the bell, badge and favicon clear without a visit to the inbox. Board-wide
notifications (no task) stay until read in the bell. Only opening clears: one that arrives while the task's panel is already open stays unread until it is read in the bell or the panel is opened again.

The web app's `useBoardEvents` puts a created notification into the inbox query and calls
`deliverNotification` (`apps/web/src/components/notifications/delivery.ts`), which asks `deliveryTarget`
where a pop-up belongs:

- Never when `popup` is false, with **Pop-ups in this browser** off, or while this window has focus (the bell shows it).
- **Desktop app:** `window.desktopBridge.notify`. The shell validates it, shows an Electron `Notification`,
  and on click brings the window forward and sends it back, and the page opens the task and marks it read. One without a
  task opens what the bell would (`notificationTarget`, `useShowNotification`), its kind read from the inbox by
  its id, else from the answer to marking it read (`poppedUp`), as the page holds only the newest 100.
- **Browser:** the Notification API, once the user allowed it in Settings, and only from one tab. Tabs elect
  it over a `BroadcastChannel`: the tab focused last delivers; with none focused yet, the tab holding a Web
  Lock does. Both are named by the board's id, so a page that doesn't know it yet waits for it before it takes part.
  Inside the desktop app the browser API isn't used. Chrome on Android grants the permission but lets only a service
  worker show pop-ups, which the app has none of: the first try throws, which is caught, and from then on the page counts
  the browser as one that can't show them. The bell has everything there.

### Asks to manage Cortex

A device that asks to [manage Cortex](cortex.md#who-can-manage-cortex) isn't a notification of a board's: it has no row,
no group and no switch, as an ask is the server's and has to be seen. Devices that can manage read the open ones with
their session (`asks` in `/api/session`), and the bell shows them above the inbox, whatever its filter, with **Allow** and
**Not now** (`devices/ManageAskRow.tsx`). They count in the badge until they are answered on any device. For as long,
Settings shows them too: their number beside **Sign-in & devices** in its list of pages and the phone's page picker (a dot
where the list is only icons), and a dot on the sidebar's **Settings** button, which takes over from the one for what
isn't set up and names both (`settings/shell/waiting.logic.ts`). A new one pops up
once where pop-ups are on (`newAsks`, `askPopup`), not those already waiting when the page opened, and its click opens
Sign-in & devices (`settingsTarget`).

### Commands that wait for a yes

These are the server's too, and handled the same ([The yes](cli.md#the-yes)): rows above the inbox on devices that can manage
Cortex (`commands/CommandAskRow.tsx`), in the badge until they are answered, and a pop-up once for a new one
(`newCommandAsks`). Each is also a row at the top of Needs attention. A click opens the question (`CommandAskDialog.tsx`).

### Badges

`useNotificationDelivery` reports the unread count whenever it changes (`badge.ts`, `showUnreadCount`):

- **Windows taskbar:** the page draws a red circle with the count (`9+` past nine) on a canvas and sends it as
  a PNG data URL with a description for screen readers ("3 unread notifications");
  `BrowserWindow.setOverlayIcon` applies it. Windows has no numeric badge API, hence the drawing. The shell
  accepts only a small PNG data URL (`parseDesktopBadge`).
- **macOS and Linux:** `app.setBadgeCount`.
- **Tray:** a second set of tray icons with a red dot (`tray[-white|-black]-unread*.png`, one per tray icon
  style, rasterised by `scripts/build.ts`) replaces the tray image while anything is unread, and the tooltip
  carries the description. The dot is ringed in the opposite colour to the glyph so it reads on any panel.
  A Mac's menu bar has one template image with the dot in it (`trayUnreadTemplate*.png`), which macOS colours.
- **Browser:** the same circle drawn on the tab's favicon; the original returns at zero. Not used in the
  desktop app.

### Settings

`AppSettings.notifications` (stored under the `notifications` settings key, exported in backups): a switch per group of
kinds (`NOTIFICATION_SWITCHES`), on for every board. A group that is off is off everywhere: nothing in the bell and no pop-up.

| Switch                                   | Kinds                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| An agent needs you (`needs_you`)         | `thread_waiting`, `session_waiting`, `thread_waited`, `agent_request`, `review_finished`, `suggestion`, `automation_draft`, `start_request` |
| Pull requests (`pull_requests`)          | `pr_checks_failing`, `pr_changes_requested`, `pr_ready`                                                                     |
| Sail ran into trouble (`sail_trouble`)   | `sail_failed`                                                                                                                 |
| Work has gone quiet (`quiet`)            | `task_quiet`                                                                                                                  |
| Other news (`news`), off unless switched on | `task_unblocked`, `sail_notice`                                                                                            |
| None, always shown                       | `backup_notice`, `yes_passed_on`                                                                                                               |

Only switches the user set are stored, so one they never touched follows its default. Until migration
`113_notification_switches` each kind had a switch of its own: a group is on if any of its kinds was. Links to a kind's
row open its group's.

**Pop-ups in this browser** (**on this computer** in the desktop app) isn't one of them: it is kept in this browser or desktop app (`useNotificationPrefs`), is on
by default, and only stops this device's pop-ups. The bell and the badges go on as before. In a browser, switching it on asks
for the permission pop-ups need; while the browser hasn't been asked, or blocks them, the row says so and what to do
(`popupsView`).

### The bell's filter

The popover filters by **group**, not kind, so the row stays one line however many kinds exist.
`NOTIFICATION_KIND_GROUP` (contracts) maps every kind to Agents, Tasks, PRs, Reviews, Sail, Suggestions or Backup; it is an
exhaustive `Record`, so a new kind has to pick one. The chips show only the groups present in the inbox.

### Agent requests

Any agent can flag any task for the user with `request_attention(task, message)`: when it is blocked, unsure, or has
something to look at, such as plans ready for approval. The board decides nothing about when; users tell their agents
(in a prompt or custom instructions). The request is stored on the task (`attention_message`, `attention_actor`,
`attention_requested_at`, `029_task_attention_request.sql`, in backups) because attention is otherwise derived from
board state. It becomes an `agent_request` attention reason (the agent's message), so the card, the **Needs
attention** list and the `attentionOnly` filters show it, and the same write sends the `agent_request` notification.

- A new request replaces the standing one, and notifies again (a new `requestedAt` is a new dedupe key).
- It stands until the user dismisses it (**×** on its row in the panel's [Now](board-layout.md#now), `DELETE /api/tasks/:id/attention-request`) or
  an agent calls `request_attention(task, clear: true)`. Opening the panel marks the notification read but leaves the
  flag, so a glance doesn't lose it.
- On a Mockup first task at the user's pick, it is refused until the mockup is in the task's links, where an address in the message
  puts it ([task-lifecycle.md](task-lifecycle.md#the-mockup-in-the-tasks-links)).
- With **An agent needs you** off the flag still shows; only the notification is skipped.
- A task that is finished (moved to Done or closed) loses its request, and one can't be made on a Done task.
- The task's Logbook has `attention_requested` and `attention_cleared`.

## Decisions

- **A switch off means not recorded.** The inbox is a list of things to act on, so a group you don't want doesn't sit in it. Turning it back on doesn't bring back what was skipped.
- **The first sight of a link says nothing.** Otherwise linking a PR that already fails, or restarting after
  a poll gap, would announce old news.
- **The server decides, the window delivers.** Dedupe and switches are server rules, so every
  window agrees and the shell stays free of board logic. The cost: delivery needs a window to exist, which
  holds because the desktop app only hides it to the tray.
- **No pop-up while the window has focus.** The bell already shows it; a toast on top is noise.
- **The page draws the Windows overlay.** The main process has no canvas or text rendering, and a bundled
  image per count can't cover `9+` and screen scaling cleanly. Costs a data URL over IPC, validated.
- **A browser and the desktop app open at once both pop up.** They can't see each other; switch **Pop-ups in this browser** off in one of them if that bothers you.

## Alternatives considered

| Option                                                 | Why not chosen                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| The shell listens to SSE itself and notifies           | Duplicates the board's event handling in the main process, against `apps/desktop/AGENTS.md`      |
| A Web Lock alone picks the delivering tab              | The lock holder is arbitrary, and could pop up while another tab of the same browser is in front |

## Code map

| File                                                              | What it does                                                                 |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `apps/server/src/services/attention.ts`, `commands/actions/taskChanges.ts`     | `request_attention`: the request, its notification, clearing it              |
| `apps/web/src/components/task/NowCard.tsx`                        | The request's row in the panel, with its ×                                   |
| `packages/contracts/src/notifications.ts`                         | Kinds, `InboxNotification`, settings, `badgeText`                            |
| `apps/server/src/db/migrations/014_notifications.sql`             | The table                                                                    |
| `apps/server/src/db/repos/notifications.ts`                       | SQL                                                                          |
| `apps/server/src/services/notifications.ts`                       | `notify`, list, read, pruning                                                |
| `apps/server/src/services/links.ts`, `reviews.ts`, `sail.ts` | The producers, and for links the auto-read                                   |
| `apps/server/src/services/core.ts`                                | `fx.notified` and the two events                                             |
| `apps/server/src/http/routes/notifications.ts`                    | REST                                                                         |
| `apps/web/src/components/notifications/`                          | Bell and inbox, settings section, delivery, badges, `notifications.logic.ts` |
| `apps/desktop/src/main.ts`, `preload.ts`, `shell.logic.ts`        | Pop-ups, taskbar overlay, tray image, IPC validation                         |
