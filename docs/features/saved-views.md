# Board filters and saved views

Board tasks: #83 (builds on #22's in-progress filter and #7's epic filter), #572 (the filter field, typed filters and
the search in descriptions; [mockup](https://claude.ai/artifact/SzxmvmVbGZVuTWvqfCxPmn)).

The board filters by status, model tier, Sail flag, labels, epic, dates, words and a few yes-or-no filters, picked in a
panel or typed (`label:bug -status:done updated:<7d`), and any set of filters can be saved as a named view. This doc covers how filters are stored, how they match, and how views are kept.

## How it works

### Filters are URL params

Every filter is a param of the board's URL (`BoardFilterParams`, `packages/contracts/src/savedViews.ts`), so any
filtered board can be bookmarked or shared, and Back undoes a filter. A default board has an empty search. The
[list view](list-view.md) reads the same params. Whether the list or the board shows isn't one: it is a choice per device.

| Param        | Filter                                                                                  |
| ------------ | --------------------------------------------------------------------------------------- |
| `project`    | Scopes the board to some projects: ids, comma-separated ([The project scope](#the-project-scope)) |
| `epic`       | Shows only that epic's band ([epics.md](epics.md#on-the-board))                         |
| `labels`     | Comma-separated labels, any of them ([labels.md](labels.md))                            |
| `status`     | Comma-separated statuses, any of them                                                   |
| `tier`       | Comma-separated suggested model tiers (`light`, `standard`, `deep`, `none` for no tier) |
| `sail`  | Comma-separated per-task Sail flags: `on`, `off`, `default`                        |
| `q`          | Words, all of them: in the title, `#number`, ticket keys, labels or [description](#descriptions). `label:bug` in it is a word too |
| `mistakes`   | [Typed filters](#typed-filters) that can't be applied, as they were typed. They filter nothing |
| `not`        | What to leave out, as comma-separated `key:value` pairs: `label:docs,status:done`       |
| `updated`, `created` | Changed or made within a time (`<7d`) or longer ago (`>30d`), in `h`, `d` or `w` |
| `due`        | The same ahead, or `overdue`. A task in Done or without a date never matches            |
| `attention`  | `true`: only tasks that need attention                                                  |
| `approval`   | `true`: only tasks that need the owner's approval ([Cortex](cortex.md#approval)) |
| `pr`         | `true`: only tasks with a pull request                                                  |
| `blocked`    | `true`: only tasks blocked by an open task                                              |
| `priority`   | `true`: only priority tasks                                                             |
| `manual`     | `true`: only manual tasks                                                               |
| `plan`       | `true`: only tasks with a plan                                                          |
| `inprogress` | `true`: only In Progress tasks, from every project ([board-layout.md](board-layout.md#in-progress-all-projects)) |
| `archived`   | `true`: include archived tasks                                                          |

The router parses a param as JSON when it can (and writes a string that looks like JSON quoted, so the URLs the app
makes round-trip), so a hand-typed `?q=1e3` reads as the number 1000. The schema accepts a number for text and a boolean or `"true"` for a
flag, and **drops a value it can't read instead of failing the page**. `readFilters` (`boardFilters.logic.ts`) turns
the params into a `FilterState`, dropping unknown list values and writing lists in the order of their choices, so the
same filters always make the same URL. `filterParams` goes back. The hooks in `boardNavigation.ts`
(`useBoardFilters`, `useChangeFilterTerms`, `useResetFilters`, `useApplyFilterParams`) read and write them; a change keeps
the open task (`?task=`) and the project scope.

### Matching

`buildLanes` takes `taskFilters` (status, tier, Sail flag, approval, blocked, priority, manual, has a plan, the dates, and all that is left out) beside the older filters. These look
at the task itself, never at its epic: unlike text, attention, PR and labels (which also match a task through its
epic, so a matching epic shows all its children), a status filter must not let an epic's derived status stand in for
its children. An epic with no matching children shows only when it passes the same filters itself, so a filter leaves
no empty bands behind; one whose tasks were all left out (`not`) goes with them, but one found by its description stays. Lanes with no match are dropped, as for any filter.
The epic chosen with `?epic=` keeps its band without any tasks, but not when another filter took them: then nothing matches.

Within one filter, choices are "any of" (`status=review,done` is Review or Done); different filters are "all of", and so are
the words of the text (`"in quotes"` is one). What is left out goes by the task itself.
`In progress, all projects` is also a status filter, but it additionally ignores the project scope.

### The filter field

One funnel button in the top bar, left of List / Board (`FilterControl`). Closed with filters on it shows their number and
an × that resets them, no name and no chips: the tooltip lists them as typed. The project scope doesn't count, as a reset
leaves it.

A click, or `/` (`filter.open`), grows the button into a field as wide as the panel under it (`--filter-width`), or over the whole bar where
that is narrow (beside an open task). Under the task window `/` does nothing. Every filter is a chip in it, the project scope among them. ×,
Escape, Enter with nothing typed, and a press or a focus outside close it, and it shrinks back into the button. In the desktop app the bar is no drag region meanwhile, as a press on one never reaches the page. Both ways are
one CSS transition of a number, `--filter-drawn` (0 to 1, on with `data-drawn`), so one turned around halfway goes on from where it is. An empty frame's edges, the
clip of the content over it, laid out once, and the slide of the funnel and the chips are all worked out from it: transitions of their own run on different clocks (the page's and the compositor's) and come apart at full speed. With reduced
motion it is just there. The border and glow have only a little of the focus colour, as the open field always has the focus. The panel is an element of the top bar and not a portal: focus moves
between field and panel all the time, and `data-slot="filter-popup"` is what keeps the board's own shortcuts away.

- **The panel** (`FilterPanel`): kinds of filter and the saved views at the left, the choices of one kind at the right, each
  with how many tasks have it in the project scope, archived ones too while they show. Labels nothing there has are left out; one that only epics have
  is listed without a number. The rest go by use, those chosen when the panel opened first, with **Any of** and
  **Without**. Under them the number of tasks the view shows (`shownTaskCount`: the board's has its priority lane, the list's what a search finds in other projects), **Reset** and **Save view…**, which asks for the name in its place.
- **While a word is typed** suggestions take the panel's place (`suggest`, `filterSuggest.logic.ts`): searching for it, the
  filters it could start, or the values after a `key:`. Enter and Tab take the marked one; Tab leaves a plain word alone.
- **Keys.** Down from the field goes into the panel, the arrows go through it, and typing there goes on in the field. Backspace in
  an empty field, or a click on a chip, makes a chip text again.
- **On a phone** (`PhoneFilter`) the button opens the field and the panel over the whole screen, one kind at a time. The keyboard comes up
  only with a tap in the field. The filters that are on are chips in a row under the top bar; a tap changes one.

### Typed filters

`packages/contracts/src/taskSearch.ts` cuts a text into tokens and says which are filters; `filterTerms.logic.ts` reads them
against the board's labels, epics and projects. The keys are `is`, `has`, `status`, `label`, `epic`, `tier`, `sail`,
`updated`, `created`, `due` and `project`. A comma is "or", a minus in front leaves out, and quotes hold a value with spaces.
A task must pass every `is:` and `has:`, so those are written apart: a comma in one (`is:blocked,priority`) is a mistake, except
after a minus, where any of them is left out.
There is no AND, OR, bracket or ORDER BY.

A finished filter leaves the text and becomes a **term**, one chip. Terms are only another way to write the URL's params (`filterTerms`,
`filtersOf`), so what is typed, picked or in a view is the same. A new term joins the one about the same thing and wins from
its opposite; an epic and each date have one value, and two in one filter (`epic:#1,#2`) is a mistake. `is:active` looks at every project, so choosing a project ends it.

**Nothing typed is dropped.** What names something the board doesn't have (`status:reviw`, a label that is gone) filters nothing, with
all of its values, also when the last of them was picked from the suggestions. It
stays in `mistakes` as it was typed, is amber in the field, and a note offers the nearest value there is (`mistakeFix`); closed, the
note is a strip under the top bar. A key there is no filter for (`owner:alex`) is searched for as words, and the empty result says so;
while it is typed, a note offers the same word with the nearest key (`withKey`).

`q` holds only words, so a URL or view from before there were typed filters finds what it did: `?q=label:bug` looks for that
text. The field shows it in quotes (`asWords`), as it would be typed to be a word.

### Descriptions

The board's page has no descriptions (`TaskSummary`), and they would make its snapshot much larger. So the page shows its
own matches at once and, 250 ms after the last key, asks `GET /api/tasks/search?q=&includeArchived=` for the tasks that match only
with their description (`searchDescriptions`): each word is on the card or in the description, and at least one in the
description alone. The page asks once for all that is on it (`useAskDescriptions` in `Board`), so what comes into view while one
types waits for the same pause. A single letter isn't worth asking for (`searchedInDescriptions`), and each word is sent in quotes, so `"status:done"` stays
one. Offline the question fails at once and only the page's own matches show. The answer is ids with the
text around the word, which the card and the row show so it is clear why they are there (`DescriptionExcerpt`). "Looking in
descriptions too…" shows over the tasks when it takes longer than a moment. A changed task asks again
([live sync](live-sync.md)). An epic found by its description doesn't bring its tasks along.

### Nothing found

The board and the list both show `NoMatches`: each filter that alone hides the tasks, with how many come back without it, and
**Reset filters**. With a single filter the reset has that number (`waysOut`). It waits for the descriptions first.

### The project scope

`?project=` is a list of project ids, like `?labels=`. One id is a list of one, so older URLs, bookmarks and saved
views keep working. The sidebar's project rows set it. **All projects** clears the list, and so does removing the last
project or adding every one, because none and all of them are the same board. Ids of projects that don't exist are ignored (`parseProjectScope`
with the board's projects), and the board writes the ids in lane order (`formatProjectScope`) so a subset always makes the
same URL. A saved view keeps whatever order it was saved in, and `sameFilters` compares the ids as a set, so a view
still matches the board when the order differs.

The scope survives a restart. The URL stays the source of truth while the app runs; whatever scope the board's URL shows
is also kept in this browser (`useProjectScope`, localStorage key `project-scope`, written by `useRememberProjectScope`
in `AppFrame`). It follows the URL rather than each place that sets the scope, so the sidebar, the palette, a saved
view and Back all count, **All projects** forgets it, and ids of deleted projects are dropped once the board has loaded.
The in-progress filter and other pages leave it alone. The desktop shell always loads the bare board URL, so the first
time the board is shown in a page load, a bare `/` is replaced with the remembered `?project=` (`createBoardRestorer`):
before the first render when the app starts on the board (`main.tsx`), and on arriving at it when the app started on
Settings or Stats (a reload there). A URL's own `?project=` wins, and so does `?inprogress=`, which looks across every
project. After that the URL rules: moves inside the app keep their `?project=`, so only **All projects**, or opening
a URL without one, forgets the scope. It is per browser, not a server setting, and the other filters still reset on
restart.

On a computer the scope is shown and changed in the sidebar's project rows
(see [board-layout.md](board-layout.md#the-sidebars-projects-list)). Which projects the sidebar lists is a choice of its own
that leaves the scope alone ([board-layout.md](board-layout.md#which-projects-are-listed)). The filter field has it too, as `project:web-shop`. The board
header keeps its "Board" title. A phone's top bar names the project and switches it. The new-task default and the palette's "Current
filter" hint need one project, so they apply only when exactly one is shown; with several, the palette lists the shown
projects first. The palette's go-to-project still means "show only this project".

### Saved views

A view is a name and the filter params as they were (`SavedView`: `id`, `name`, `filters`). The project scope is
part of it only when the user says so, and the open task never is.

- **Where they live.** The `savedViews` app setting, one list in the order the user keeps (`SavedViews`, at most 50,
  names up to 60 characters). It is on the server, so every browser sees the same views, and it is in the **backup
  allow-list** (`EXPORTED_SETTINGS`), so a restore brings it back. Changing it is `PATCH /api/settings` with the whole
  list; the server keeps the first of a repeated id. There is no SSE event for settings, so another open browser
  shows a new view after its settings query refetches, which the sidebar does when the window gets focus. Saving
  there before that can still overwrite a view added meanwhile elsewhere (the list is replaced whole), and the server
  refuses a list in which two views share a name (ignoring case).
- **Saving.** **Save view…** in the filter panel asks for a name in its place, and in the palette opens `ViewDialog` (`viewDialog`
  in `useDialogs`). Names are unique ignoring case. It is disabled with nothing to save. Filters are stored normalised
  (`normalizeParams`).
- **Projects.** With projects selected, both ask **Only for …** (`OnlyForProjects`), off at first. Ticked, the view has a
  `project` and goes to those projects; otherwise it has none and keeps the ones the board shows
  when it is applied, so one view serves every project. With no other filter on, it is ticked and can't be changed, as the
  projects are all there is to save. Editing keeps the view's own projects, deleted ones too (**Only for deleted projects**),
  until it is unticked. A view from before the choice has the projects it was saved with.
- **Switching.** The sidebar's **Views** section (hidden until there is one) applies a view on click; edit (`ViewDialog`: the name, and **Only for …**) and delete
  show on hover (a delete shows a toast with **Undo**). The filter panel's views and the palette's **Views** group do the same. Applying (`withView`) replaces every
  filter, the project scope only when the view has one, and leaves the open task.
- **Active view.** The view whose filters equal the board's now (`activeView`, order- and blank-insensitive) is marked
  in the sidebar, the filter panel and the palette, and on a phone named in the row of chips. A view without projects
  matches whichever are shown, and one that names them comes before it. Nothing tracks "the view you came from": change a
  filter and it is simply no longer that view. Saving again under the same name is refused; edit or delete first.

## Decisions

- **The URL is the one representation.** A saved view is the search the board would have, so applying it is a
  navigation, and the URL, a bookmark and a view can't drift apart.
- **No query language.** The task asked for something like JQL. Filters with a `key:value` each cover what the board can be asked,
  read the same as the panel's choices, and can be made by clicking. Brackets and OR between kinds of filter would need a
  second representation that the panel, the chips and old views couldn't show.
- **A mistake is shown, not guessed.** Applying `status:review` for `status:reviw`, or searching for it, would show a board
  the user didn't ask for.
- **One field, and it is put away.** The sidebar's search field and the filter menu each did half. The field shows only
  while it is used, and the top bar's Search (Ctrl K) stays what goes to things.
- **Filters left the persisted board view.** Needs attention, has PR, show archived and in-progress used to live in
  `board-view` in localStorage, and the search text in memory. They are URL params now; the persisted view keeps only
  layout (collapse state, folded epics, the priority lane's pinning). A filter no longer outlives a reload on its own, but
  a view (or the URL) brings it back. `migrateBoardView` drops the old keys.
- **Views on the server, not per browser.** The task first suggested a per-browser preference like the layout ones.
  Views are work a person builds up and wants on every machine and in a backup, unlike a column's collapse state.
- **One list, replaced whole.** Views are few and ordered, so a setting holding the list is simpler than a table with
  positions; the cost is that two browsers saving at the same moment, the last write wins.
- **A view keeps the projects by default.** It used to take the project scope with it always, so "No backlog" saved in one
  project went back there, and saved with none went to all of them. An absent `project` now means "as they are", which
  needed no new field; "always every project" is no longer something a view can say.

## Code map

| File                                                                 | What it does                                                          |
| -------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `packages/contracts/src/savedViews.ts`                               | `BoardFilterParams`, `SavedView`, limits                              |
| `apps/web/src/components/board/boardFilters.logic.ts`                | Params ↔ filter state, equality, counts, task-level matching |
| `apps/web/src/components/board/boardNavigation.ts`                   | The hooks that read and change filters in the URL                     |
| `apps/web/src/components/board/board.logic.ts`                       | `buildLanes`' `taskFilters`                                  |
| `packages/contracts/src/taskSearch.ts`                               | Tokens, the filters' keys, words, what a card says, excerpts |
| `apps/web/src/components/filter/filterTerms.logic.ts`                | Terms ↔ filters, reading typed ones, mistakes, the count     |
| `apps/web/src/components/filter/filterSuggest.logic.ts`              | The kinds, their choices with counts, suggestions            |
| `apps/web/src/components/filter/useFilterField.ts`, `FilterInput.tsx` | The field's state and its actions; the chips and the input           |
| `apps/web/src/components/filter/FilterControl.tsx`, `FilterPanel.tsx`, `FilterSuggestions.tsx` | The button that grows, the panel, the list under a typed word; the last two are a script of their own (`useFilterPanels.tsx`) |
| `apps/web/src/components/filter/PhoneFilter.tsx`                     | The phone's button, full screen and row of chips                      |
| `apps/web/src/components/filter/FilterResults.tsx`                   | Nothing found, the strip for mistakes, "Looking in descriptions"      |
| `apps/web/src/components/filter/useDescriptionSearch.ts`, `DescriptionExcerpt.tsx` | Asking the server, and the text on the card             |
| `apps/server/src/services/descriptionSearch.ts`                      | The search in descriptions                                            |
| `apps/web/src/components/views/views.logic.ts`, `ViewDialog.tsx`     | Names, add, edit, remove, the active view; the dialog |
| `apps/web/src/components/views/OnlyForProjects.tsx` | The choice to tie a view to projects |
| `apps/web/src/state/views.ts`                                        | `useSavedViews`, `useViewActions` over the settings query             |
| `apps/web/src/components/sidebar/ViewsSection.tsx`                   | The sidebar list                                                      |
| `apps/server/src/services/settings.ts`                               | Storing `savedViews`, the backup allow-list                           |
