# Checks and tests

Board task: #624.

A change is checked twice. Before it is pushed, and again on its pull request, it runs **the checks it can affect**:
everything that only reads the code, then the tests that run the functions it changed. After it is merged, **the full
run** runs everything on `main`, on Linux and on Windows, and a release is built only from a commit where that was
green. So a pull request answers in a minute or two, and what its smaller set missed is found minutes after the merge,
with somebody told.

## How it works

### `pnpm check`

One command, for people, agents and CI (`scripts/check.ts`):

```sh
pnpm check               # what this branch changes, uncommitted work included: run it before you push
pnpm check --plan        # which tests that would be, and why each
pnpm check --static      # everything that only reads the code, and the builds; no tests
pnpm check:all           # everything, as the full run does on one system
```

1. It compares the files as they are with the commit where the branch left `origin`'s default branch.
2. It runs the **static checks** all at once: format, doc links, lint, types, unused code, copies kept in two places,
   the shipped skills, the required checks' names, and the web build when something in it changed (it holds the first
   download to its size). CI adds the server bundle and the desktop build. A change to text only runs the first two.
3. Only if they pass, it runs the **tests that can see the change**. A lint mistake is told in seconds, not after the
   tests.

Locally the lint rules that need types run on the changed files, and the others on every file; CI runs all of them on
every file. `tsc` keeps what it found in `node_modules/.cache`, so a second run checks only what changed.

### Which tests can see a change

The full run records, for every test file, **which functions it really ran** and which files of the repository it read
(`scripts/check/record.ts`, V8's own coverage). That is the **test map**. Following imports instead is no use here:
most server tests start the whole app, which imports everything.

| What changed                                       | What runs                                                                               |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| A test file                                        | That file                                                                               |
| A line in a function                               | Up to 6 of the test files that run it: its own first, then quick ones about little else |
| A constant, schema or class at the top level       | Up to 12 of those that name it, and 12 that run a function using it                     |
| Only a file's imports, or its loose statements     | Up to 6 of those that run anything in it                                                |
| Any file with a test beside it (`x.ts`, `x.test.ts`) | Its own tests, always                                                                 |
| A file that tests read, or one added to a folder they list | Up to 12 of those tests                                                         |
| A migration                                        | The tests of the database, backups and old boards                                       |
| Anything in the server, the contracts or the skills | 20 **key tests** too: those that run the most of the server for their time             |
| A type or a comment                                | Nothing more: `tsc` has checked it                                                       |
| One app's `package.json`, test config or test setup | That app's tests |
| The lockfile, the shared TypeScript config, the contracts' exports, this command | Every test |
| A test file the map doesn't know                   | It runs, whatever changed                                                                |

Of the tests picked for one function or name, at most two are slow (6 seconds or more): a wide test runs half the
server and says little about one function. What a test starts as a process of its own isn't recorded, so such code is
in the list of what always runs, below. Why each test was picked is in `pnpm check --plan`. Without a map, or with
one written in a newer form, every test runs. The list of what always runs is `scripts/check/rules.ts`; a path in it
that no longer exists fails the check, since it would guard nothing.

The map's lines are those of the commit it was recorded at. Changes since then are followed through git's diffs, so a
map that is some hours old still finds the right functions.

**What it misses.** The map holds 12 tests for a function. One that 70 tests run, such as `startServer`, can break in a
way that only a test further away sees. So does behaviour that differs on Windows. Both are the full run's to find.

### A pull request

`.github/workflows/ci.yml` runs `scripts/check.ts --ci` on one Ubuntu machine. When the picked tests would take one
machine longer than 75 seconds, they go to up to four others. `check (ubuntu-latest)`, which the
[ruleset](github-setup.md) requires, runs whatever happened before it. It passes only when the affected checks passed
and the other machines did too, or there was nothing for them to do. A cancelled or skipped job is not a pass.

### The full run

A merge to `main` starts `.github/workflows/full-run.yml`. One run goes at a time. Merges that land meanwhile share the
next one: each has a run that waits, and when its turn comes, one that `main` has moved past ends in its first job
(`scripts/full-run/planning.ts`). So does one whose commit passed already. Nothing runs while `main` stands still.
**Actions → Full run → Run workflow** starts one by hand, for the newest commit or the one whose sha you give. A run
does, side by side:

- every test on Linux (4 machines) and on Windows (6), split by how long each file took the last time;
- all static checks and builds, and the desktop build on Windows;
- [Cortex's image](cortex.md#the-image), for both platforms and run as a host would, when one of its files changed
  since it was last built (`IMAGE_FILES` in `scripts/full-run/planning.ts`) or a day went by;
- the Mac app when its last build is a day old, signed ad hoc and not published.

It is never cancelled: a commit whose run was cut short would have no answer. Runs that wait for another are all kept
(`queue: max`), so a merge can't push out one started by hand.

The job after them, the **verdict**, is the only one that says green. It asks that every job the plan wanted succeeded, and
that every part of the tests left its result with every file in it. Anything skipped, cancelled, missing or silent is
red (`scripts/full-run/judging.ts`), and so is an error outside the tests, whatever the tests beside it did, or a run
that recorded no map. It then

1. writes the map and the **state** (the last green commit, the red spell `main` is in, the last 30 runs with what failed, each file's time) to
   `refs/full-run/latest`, a git ref outside the branches and tags. It always holds one commit, and `pnpm check`
   fetches it with the access you have to the repository. Only a commit of `main` that isn't behind the last green one
   moves them on: a release can ask for an older commit, and anyone for one of a branch;
2. writes the commit status **`full run`**, which releases go by. Only a status written by GitHub Actions counts. A red
   one is written before the rest.

A test file that fails runs once more by itself. If it passes then, the run stays green, and the file is listed as
**unsteady** in the run's summary and the state. A red commit isn't run again by itself: the next merge's run judges
its changes too, and one can be started by hand.

The exception is a run that failed only because GitHub had no machine for a build, a static check or the image
(`mac: abandoned`). It is red, but says nothing about the commit, so a last job, `retry`, starts the run again, at most twice
for a commit (`retriesRun` in `scripts/full-run/judging.ts`). It does so only for the commit `main` is at, and never
for a release. The new run is told which commit it is for, and ends in its first job when `main` has moved on or that
commit has had an answer since. A part of the tests without a machine is a failure like any other, as it also left no result.

### When `main` is red

The board's automation **Main is red** looks at the state every 10 minutes and acts on three things
(`scripts/full-run/alarm.cjs`, its check script):

| What                | When                                                                      |
| ------------------- | ------------------------------------------------------------------------- |
| Red                 | A full run of `main` failed, and none of that commit or a later one has passed since |
| Silence             | `main` moved three hours ago or more, and no full run has judged it: the runs have stopped, or the merge started none (`[skip ci]`) |
| An unsteady test    | It failed and then passed in 3 of the last 20 runs                        |

An agent then makes one task with what failed, the runs and the commits since the last green one, flags it for Sail
and for you. **One red spell is one task**, found by the `spell` the script gives: when its first run failed. The verdict keeps
that until the newest red commit, or a later one, passes. So it stays the same whatever fails meanwhile, and a commit that
fails again after it passed starts another. Other failures start another look (and so does every six hours), which puts them on that task
as a note. A silence has its `spell` too, which lasts until a full run ends, and another look every day. If the task was finished and `main` is still red, the look opens that task again rather than making another. Until the automation is switched on, GitHub's own mail about a
failed run is all there is.

The script tries a git command that talks to GitHub again after 10 and after 30 seconds, unless trying again can't help.
When it still fails the check fails, and three of those in a row pause the automation: for 30 minutes when it was only the network,
else until you resume it ([auto-pause](sail.md#health-and-hints)).

The automation holds a copy of the script. After a change to the file, propose it there (`draft_automation` with
`replaces`).

### A release

`release.yml` starts with the full run of the commit its tag names. When that commit has the green status, that takes
seconds; else everything runs then, Windows included, and nothing is built or published unless it ends green. The release itself
is out by then, so `pnpm release:ready` checks a draft just before it is published
([releases](releases.md#the-full-run-first)).

## Writing tests

Every test is run, read and kept up by somebody for as long as it exists. Most of the 12,000 there were by the end of
2026 repeated what another test, a type or a lint rule already held, so about two thirds were removed or folded into wider ones (#624). Before you
add one, ask **what breaks for a user if this code is wrong, and what would tell us today?**

**Add a test when**

- a mistake would lose or leak data, let somebody in, merge or delete something, run an agent unasked or cost money;
- it is a migration, a backup or restore, or anything that reads what an older version wrote;
- several parts have to work together: call the real app through the harness (`apps/server/src/test/harness.ts`) and
  check what the caller sees;
- a bug got through. One test that fails without the fix, in the file that covers the area;
- the logic has real cases that are easy to get wrong: a parser, a schedule, a state machine. One table of cases, not
  a test each.

**Don't add one when**

- `tsc`, a lint rule or a zod schema already refuses the mistake. If one could, write that instead: it is told in the
  editor (`scripts/lint/plugin.ts` has our own rules);
- it repeats the code: the value of a constant, a label's wording, a class name, that a function calls another;
- a wider test already goes through the code. Add a line to that test rather than a file;
- it only checks a mock;
- it is for a small, cheap mistake that the next person to open the page would see.

**How**

- Prefer one test of a whole path to ten of its parts. Put it next to the code, in `x.test.ts` for `x.ts`, so that
  `pnpm check` always picks it with the file.
- Wait for what should happen, never for a time. An unsteady test makes every result doubtful: fix it or remove it.
- Close what the test has open before its folder goes, in the same `afterEach`: Windows removes no folder with a file
  open, and `onTestFinished` runs after `afterEach`.
- Keep a file under about 6 seconds: slower ones are picked last. Starting processes, a whole server or a git
  repository is what costs, most of all on Windows.
- While you work, run the test you are on (`pnpm --filter @repo/server test src/services/tasks.test.ts`), and `pnpm
  check` once before you push. CI repeats it, and the full run does the rest, so running every test by hand isn't
  needed.

## Decisions

Cross-cutting: ADRs [0063](../decisions/0063-pull-requests-run-what-they-affect-and-main-runs-everything.md) and
[0065](../decisions/0065-a-merge-starts-the-full-run.md).

- **Six tests for a function, two of them slow.** With the key tests and the edited ones, the 40 pull requests before this would have run 22% of all test time in the middle and 42% at the third
  quarter; 5 of them would have run everything. Every test that ran a function would be most of them, for code
  that each request goes through.
- **The map is published only by a green run**, so it never comes from a run that stopped halfway.
- **A ref, not an artifact or a cache.** An artifact can only be downloaded signed in, and runs out; a ref comes with
  the access you have to the repository, works offline once fetched, and is replaced in one step.
- **Green is said last, red first.** Releases and the next run go by the commit's status alone, so it may be green only
  once the map and the state are kept. When keeping them fails, the commit has no answer: the next merge's run gives
  one, and the alarm's silence rule tells. Nothing that goes wrong later can hide a red one.
- **The required jobs are named in the code**, not read from the workflow, so dropping one from the verdict's `needs` is
  red rather than one check fewer.
- **A second try, out loud.** Without one, a single unsteady test among thousands would turn `main` red; kept quiet,
  it would hide real races.

## Alternatives considered

| Option                                          | Why not chosen                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `vitest --changed`, following imports           | Picked 86 to 96% of the server's test time: most tests import the whole app                      |
| Picking by package                              | 138 of 184 merges touched the shared package, which everything uses                              |
| Every test on every pull request, on more machines | Starting machines is a minute by itself on Windows, and failed there mostly by chance         |
| The full run on GitHub's schedule               | It started twice in 19 hours (#634, #638)                                                        |
| A full run for each merge, the overtaken ones too | A busy hour would run commits nobody asks about                                                |
| A merge queue                                   | Built for many people merging at once, and it puts the full run's minutes back in front of each merge |

## Code map

| File                                 | What it does                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| `scripts/check.ts`                   | `pnpm check`: what changed, the static checks, the tests                              |
| `scripts/check/steps.ts`             | The static checks, and which a change needs                                           |
| `scripts/check/pick.ts`, `rules.ts`  | Which tests can see a change, and what the map can't know                             |
| `scripts/check/record.ts`, `recordSetup.ts`, `recording.ts` | Record which functions a test file ran (`RECORD_TESTS_TO`)     |
| `scripts/check/testMap.ts`, `store.ts` | The map, and the ref it is kept in                                                   |
| `scripts/check/vitest.ts`, `exitCodeReporter.ts` | Runs test files, and makes sure that each ran and nothing failed beside them; splits them over machines |
| `scripts/check-copies.ts`            | Texts kept in two places                                                              |
| `scripts/lint/plugin.ts`             | Our own lint rules; the import rules are in `.oxlintrc.json`                          |
| `vitest.config.ts`                   | Every package's tests as one run                                                      |
| `scripts/full-run/plan.ts`, `planning.ts` | What a full run has to do                                                        |
| `scripts/full-run/run.ts`            | One part of its tests, with the second try                                            |
| `scripts/full-run/verdict.ts`, `judging.ts`, `state.ts`, `github.ts` | Green or red, the status, the state                   |
| `scripts/full-run/alarm.cjs`         | The automation's check script                                                         |
| `.github/workflows/ci.yml`, `full-run.yml`, `release.yml` | The pull request, the merge, the release                         |
