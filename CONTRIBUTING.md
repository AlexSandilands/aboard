# Contributing

Conventions for people and agents are in [AGENTS.md](AGENTS.md), with one per app. Design docs (how
each feature works and why) are in [docs/](docs/README.md).

## Setup

You need Node 24+ and pnpm.

```sh
pnpm install     # also installs the git hooks
```

## Running

```sh
pnpm dev         # this computer's Cortex on :4319 (its runner on :4318), Vite on http://127.0.0.1:5317
pnpm desktop     # pnpm dev plus an Electron window on the Vite server
pnpm sandbox     # this checkout on free ports with a throwaway data dir and example data
pnpm sandbox --desktop   # the same, plus an Electron window ("Sandbox" in its title) on it
```

`pnpm dev` runs the server as this computer's [Cortex](docs/features/cortex.md): `local` sign-in, so the
browser and agents on this computer need no credential, and this computer's runner inside it, which joins
it as a machine. It uses your real data folders (`~/.aboard-cortex`, and `~/.aboard-runner` for the runner)
and the default ports. From a git worktree, or whenever you don't want to touch your own boards, use
`pnpm sandbox` instead (`pnpm sandbox stop` ends it). `pnpm sandbox --desktop` is the way to try the
Electron shell from a worktree; it can run beside your real desktop app.

In `pnpm desktop`, web edits hot-reload and server edits restart the server (the board reconnects on its
own). Changes under `apps/desktop` need a restart. To try the built app without packaging it:
`pnpm desktop:build && pnpm --filter @repo/desktop start`.

### Stopping on Windows

Stop with `Ctrl+C`. Each script runs through `cmd`, which asks `Terminate batch job (Y/N)?`: answer `y`
(more than once if asked), and run `reset` if the terminal is left garbled. To check nothing is still
holding the ports:

```sh
netstat -ano | grep -E "127.0.0.1:(4318|4319|5317) " | grep LISTEN   # empty when everything has stopped
taskkill //PID <pid> //T //F                                    # for anything still listed
```

`ABOARD_CORTEX_PORT` moves the server (Vite follows it), `ABOARD_RUNNER_PORT` this computer's runner and
`ABOARD_WEB_PORT` Vite; `ABOARD_CORTEX_HOME` and `ABOARD_RUNNER_HOME` move their data. The server only
accepts browser writes from its own port and the Vite port, and only from this computer.

### Screenshots

The README film (`demo.avif`) and the task panel screenshot (`task-panel.webp`) in `.github/assets/` were taken
from `pnpm sandbox --seed showcase`, a busy example board, so they never show real work. Take new ones from it
too.

`pnpm demo:record` records the film again, in about two minutes. It needs an ffmpeg with SVT-AV1
(`ffmpeg -encoders` lists `libsvtav1`), and Playwright's Chromium (`pnpm exec playwright install chromium`). It starts a sandbox of its own, uses the real app in a browser without a
window, and photographs it frame by frame. The code is in `scripts/demo/`: what happens in the app, where the camera
goes and the line of text for each scene are in `take.ts`; the background and frame, the pointer, the change from one map
to the next and the end card are drawn in `stage.ts`. What the
example board has no data for (the machines, Sail at work, the checks of a pull request, the agents' sessions) is made up
in the page only. The film is an animated AVIF, and should stay under 3 MB so that the README loads quickly.
Try a change with `--out /tmp/demo.avif`, and add `--keep` to look at the frames.

## Checks

```sh
pnpm check       # format, lint, types, unused code, doc links, and the tests your change can affect
pnpm check:all   # the same with every test
pnpm format      # apply formatting
```

The git hooks (lefthook) format, lint and check the commit message on commit. CI runs `pnpm check` on
every PR, and every test on Linux and Windows on `main` after a merge. How that works, and when a test is worth adding:
[docs/features/checks.md](docs/features/checks.md). Commits and PR titles follow Conventional Commits:
`feat(web): add favicon options`.

`main` only takes squash-merged PRs whose checks pass; no review is required. The rules and how to change
them: [docs/features/github-setup.md](docs/features/github-setup.md).

## Contributions and the license

Aboard is under [AGPL-3.0](LICENSE), and the text in `skills/` under [MIT](skills/LICENSE). Before code from anyone else
is merged, its author has to agree, in the pull request, that it may also be offered under other licenses. That keeps a
separate paid license possible.

## Releasing

Publish a release on GitHub with a semver tag (`v1.4.2`) and generated notes; CI builds the installers,
attaches them and updates the pacman repo. Details and one-time setup:
[docs/features/releases.md](docs/features/releases.md).

## Layout

| Path                 | What                                                       |
| -------------------- | ---------------------------------------------------------- |
| `packages/contracts` | Shared zod schemas, types and helpers                      |
| `apps/server`        | Hono server: REST, SSE, MCP, `node:sqlite`, integrations   |
| `apps/web`           | The board: React, Tailwind v4, Base UI                     |
| `apps/desktop`       | Electron shell                                             |
| `skills/`            | The skill and snippet shipped to agents that use the board |

UI primitives and design tokens are adapted from T3 Code under the MIT license; see [NOTICE](NOTICE).
