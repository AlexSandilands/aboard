# List view

Board task: #356.

The main page shows its tasks as the board or as a list: a table on a computer, a page per status on a phone. Five
columns don't fit on a phone, and some people prefer a list on a computer too. Only the drawing differs. The filters, the
search, the project scope, the column sorts and the open task are the same in both, so switching between them loses
nothing. A computer's table can also be [sorted by its headings](#sorting-by-a-heading), which leaves the board as it is.

## How it works

### Choosing the view

`useTasksView` answers `list` or `board`: the one picked on this device, else the list in a narrow window (`useIsMobile`)
and the board in a wide one. Until the user picks one, a window that changes width changes its view. The choice counts
for every board of the server. The switch is **List / Board** in a computer's top bar and one button on a phone.

`useListView` (`state/ui.ts`, localStorage key `list-view`) keeps the view, the folded sections, the row height and the heading
the table is sorted by.
`readListView` reads what is stored and falls back to the default for anything it doesn't know. The computer's tab and the
phone's page aren't stored: the list opens on All, and on a phone on In Progress.

### Which tasks, in which order

`useListTasks` takes the lanes the board shows (`useBoardLanes`, without the priority lane) and `listGroups` flattens them
into one list per status. Epics have no row of their own. Priority tasks come first in their status, except in Done, then the
column's own sort applies. A sort made by hand only means something within a project, so there the projects follow
each other in lane order. With more than one project in the list, each row shows its project.

A search also lists what it finds outside the chosen projects, under **In other projects**, with the other filters
applied; a status's tab lists only those with that status (`othersUnder`). Titles mark what matched. A status with nothing
says so, and on a computer it leads to the other statuses' matches, other projects' included; only when no status has any are the
search and the filters blamed (`emptyBecause`), with [what to take off](saved-views.md#nothing-found). A task found by its description
shows that part of it beside its title.

### On a computer

`TaskTable` has a tab for All and for each status, with its count and a dot when something in it needs the user (`tabTotals`),
other projects' matches included. All shows a section per status under a thin bar that folds it and stays in view. Done starts
folded, except while filters or a search narrow the list; empty sections are left out then.

| Column   | Shows                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------ |
| Status   | The mark that opens the move menu; under the pointer, the [tick box](bulk-select.md)                    |
| Number   | With the machine's letter ([board-layout.md](board-layout.md#where-a-task-runs-on-the-card-and-panel))   |
| Task     | The project's icon, the title, the priority star, Manual and Archived                                  |
| Progress | The segments, the count and the current step                                                           |
| Now      | One thing (`taskNow`): what needs the user, else Working (not for Codex and Copilot, which only say that a session is open; the same test as [the card's glow](board-layout.md#the-glow-of-a-card-an-agent-works-on)), else a lock. Also how a Done task was closed, and the due date |
| Labels   | Two, then **+N**                                                                                       |
| PR       | The first, then **+N**                                                                                 |
| Updated  | How long ago, kept up to date ([Speed](#speed))                                                        |
| Hand off | The menu a board's card has ([agent-handoff.md](agent-handoff.md))                                     |

The columns follow the list's own width (`@container/list`), as the sidebar and an open task take from it. Labels go first;
beside an open task only the status, number, title and progress are left, with Now as an icon after the title. On a small
screen the progress goes too, and at last the number. The top bar gives way in the same manner (`@container/topbar`). Rows are
46 px high, or 36 px with **Compact rows** in the top bar.

A row opens its task as a card does (`useTaskPress`): click for the panel, double-click or Alt+click for the window,
Ctrl/⌘ or Shift with a click to [pick several](bulk-select.md), right-click for [the card menu](board-layout.md#the-card-menu).

### Sorting by a heading

A click on a heading sorts by its column, a second reverses it and a third gives the board's order back (`nextListSort`). The
first click sorts the way most wanted of that column:

| Heading  | By                                                                               | First click   |
| -------- | -------------------------------------------------------------------------------- | ------------- |
| #        | The number                                                                       | Highest first |
| Task     | The title, ignoring case, with numbers in order                                  | A to Z        |
| Progress | The share of steps done                                                          | Most done     |
| Now      | What needs the user (errors first, approvals last), then Working, then a lock    | Needs you     |
| Labels   | The first label                                                                  | A to Z        |
| PR       | The state of the one the row shows: open, draft, merged, closed, not read yet    | Open          |
| Updated  | The time                                                                         | Newest first  |

`sortTasks` goes by that column alone: priority tasks and projects aren't put first. A task with nothing in the column is last in
both directions, and ties go to the newest created. Each status is sorted on its own (`sortGroups`), and **In other projects**, which
mixes statuses, as one list. The list keeps its scroll position as a click or a live
update moves rows in it (`useStillWhileSorted`).

Where the sorted column has no room, a **Sorted by …** button beside the Task heading says so and ends the sort (`HiddenSort`); in a tight
list it has the column's name alone. A phone has no
headings and ignores the sort.

### On a phone

`PhoneList` has a page per status, side by side in a box that the browser scrolls and snaps, so a swipe follows the finger.
The tab changes once a page is more than half in view, and the swipe is over when the scroll has kept still for 120 ms: older
Safari versions have no `scrollend`. Each page keeps its own scroll position. While something is searched for there is one
list of results instead, with each task's status.

Tasks are cards, or two-line rows with **Compact rows** among the filters. **⋯** has the statuses to move the task to and then the rest of
[the card menu](board-layout.md#the-card-menu). A long press [picks the task](bulk-select.md) instead of opening that menu. What doesn't fit beside it on
a card's first line goes on a line below. A card has a button only
when the app can do something about what the task needs (`needAction`):

| The task needs                                 | Button               | Does                                 |
| ---------------------------------------------- | -------------------- | ------------------------------------ |
| Approval, with Sail on for it                  | Approve              | Opens the "Start these tasks?" window |
| An answer (a waiting session, a request, a blocked step) | Answer     | Opens the task                       |
| Work on its PR (checks, changes, a conflict)   | See the pull request | Opens it on the Git host             |

`PhoneHeader` is the top bar over both views: the project button (one project, all, or another board), the view, notifications
and the [filters](saved-views.md#the-filter-field), which open over the whole screen. What is on, the search included, is a row of
chips under the bar: a tap changes one, × takes it off. The project isn't among them, as the bar names it, nor the epic, which
has a heading in the list.

[New task](board-layout.md#new-task), Pause Sail, the command palette and the [setup guide's button](setup-guide.md#what-reminds-of-it) are in the
sidebar there (`SidebarPhoneActions`). A machine that Pause Sail
hasn't reached is named under its row, where a computer has it in the button's tooltip (`usePauseSail` serves both). A task opens in the full-screen
[task window](board-layout.md#the-task-window), and Back returns to the same page at the same place.

### Moving a task

`MoveMenu`, and the phone's **⋯** (`MoveItems` in both), list the statuses and use `useSetTaskStatus`, as the card menu does, so the plan gate still opens the plan's
editor. The task leaves the section or page it was in, so a message says where it went (`announceMoved`).

### Revealing a task

`useListReveal` answers the same requests as the board ([board-layout.md](board-layout.md#revealing-a-task)). It turns to the
task's tab or page, or unfolds its section, then scrolls to it and flashes it. Another project's match is looked for under
**In other projects** (`placeInList`). The panel's action reads **Show in list**.
An epic has no row, and a message says so. A click on a project in the sidebar filters as it does on the board
([board-layout.md](board-layout.md#the-sidebars-projects-list)); there is no target button, as the list has no lanes.

### Keyboard and screen readers

The table is a grid of `div`s with table roles. A heading that sorts is a button in its `columnheader`, which has `aria-sort`. The title is a button: Enter opens the task, Space or Ctrl/⌘+Enter picks it, Delete offers
to delete it (also while another task is open), and ↑ and ↓ go to the title above or below, with Shift taking [the pick](bulk-select.md) along. The tabs take the arrow keys, Home and End. When a task leaves its section, `useKeepFocus`
gives the focus that was in its row to the row that took its place, instead of letting it fall to the top of the page. A
button that goes as it is pressed, such as **Reset filters**, gives it to the open tab. It forgets the place once the focus goes elsewhere, except into a menu or window, which gives it back. On
a phone the pages beside the open one are `inert`.

### Speed

Rows and cards are memoized on their task object, and `reuseUnchangedGroups` keeps the list of a status whose tasks are the same, so
an update draws one row. The Updated times and due dates follow one shared timer (`useClock.ts`), which stops while the page is hidden,
and each redraws only when its text changes. `content-visibility` skips the ones off screen, which it can't do for a real `<table>`'s rows. The
list is a script of its own ([what loads when](board-layout.md#what-loads-when)), loaded by `LazyListView`: when that fails the
top bar stays, with Try again below it.

## Decisions

- **The board's data and hooks, drawn another way.** A list with filters of its own would drift from the board,
  and a saved view would mean two things. The headings' sort is the exception: it is off until asked for, kept per device, and
  not part of a saved view.
- **One status per page on a phone.** One long list hides everything below Backlog, and grouping by "needs you" shows too little
  of the project. Both were tried in the mockup.
- **No Undo after a move.** Moving to Planned approves a task and moving to Review can start a review; moving it back undoes
  neither.
- **No dragging and no dependency lines.** The move menu does it with one hand, and the lock names what a task waits for.
- **No hand-off button on a phone's cards.** It is in the open task.

## Code map

All under `apps/web/src/components/`.

| File                                                        | What it does                                                            |
| ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| `list/list.logic.ts`                                        | Groups, order, the headings' sorts, dots, Now, needs, folds, stored view, reveal steps (tested) |
| `list/LazyListView.tsx`, `ListView.tsx`, `useListTasks.ts`  | Loading the list, the list, and the tasks in it |
| `list/useTasksView.ts`, `ViewSwitch.tsx`                    | Which view is shown, and the switch                                     |
| `list/TaskTable.tsx`, `TaskRow.tsx`                         | The table on a computer: tabs, sections, columns                        |
| `list/PhoneList.tsx`, `PhoneCard.tsx`                       | The pages on a phone, the cards and compact rows                        |
| `list/MoveMenu.tsx`, `announceMoved.ts`, `StatusMark.tsx`   | Moving a task, and the status marks                                     |
| `list/useTaskPress.ts`, `useListReveal.ts`, `useKeepFocus.ts` | Opening and picking, revealing, keeping the keyboard's place          |
| `board/useBoardLanes.ts`, `useCardContext.ts`               | What both views get: the lanes and what a card can do                   |
| `board/PhoneHeader.tsx`, `filter/PhoneFilter.tsx`, `sidebar/SidebarPhoneActions.tsx` | The top bar on a phone, and what moved to the sidebar                   |
| `board/Elapsed.tsx`, `../hooks/useClock.ts`, `clock.logic.ts` | Times that stay up to date (tested)                                   |
