# 0063 Pull requests run what they affect, and main runs everything every hour

Status: Accepted. Decided with the owner on 2027-01-01 (Alex, #624). Superseded in part by
[0064](0064-a-merge-starts-the-full-run.md) (#638): a merge starts the full run, not an hourly schedule.

## Context

Every pull request ran all 12,293 tests on Linux and on Windows: about 6 minutes and 42 machine-minutes each time,
after the agent had run the same checks for two and a half minutes before pushing. Windows took most of it and caused
most failures, of which few were real. Only about 7% of the server's test time had anything to do with a typical
change. Nothing checked a release: `release.yml` built whatever `main` was at.

## Decision

- **A pull request, and an agent before it pushes, run the checks the change can affect**: all that only reads the
  code, then the tests that really run what changed. It is one command, `pnpm check`. No Windows.
- **`main` runs everything every hour that it moved**, on Linux and Windows, with the image, and the Mac app once a
  day. That run alone says that a commit is good. It is never cancelled, and whatever it can't account for is red.
- **A red `main` is told, and fixed first.** One task for each red spell, which Sail starts by itself.
- **A release is cut only from a commit whose full run is green already**, as GitHub shows it the moment it is published.
  The release's own workflow asks again before it builds, and runs the full run when there is none. A commit from before
  the full run brings its own older workflow, which asks nothing, so no release is ever cut from one.
- **What a type, a lint rule or a script can hold isn't a test.** Tests are for what hurts when it breaks, and prefer
  a whole path over its parts.

## Consequences

- `main` can be red for up to about an hour because of a change whose pull request was green. That is the price of
  fast pull requests, and accepted. Nothing red is released.
- A Windows-only mistake is always found after the merge.
- Whatever decides which tests run guards everything else, so a change to it runs every test, and it prefers too many:
  no map, a newer map or an unknown test means more runs.
- A new package must take its test config through `recorded()` (`scripts/check/recording.ts`) and be in the root
  `vitest.config.ts`, or its tests aren't in the map. A new thing that only the full run checks must be one of the
  jobs its verdict needs.
- How it works, and when to write a test: [Checks and tests](../features/checks.md).
