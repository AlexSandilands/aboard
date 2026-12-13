# Cortex

Board task: #339 (epic #357).

Cortex is the board as a cloud server: the same server as on a computer, started in the `cortex` role, with no project
folders, terminals or agents of its own. It holds tasks, plans, the Logbook and links, and serves the same REST, SSE and
MCP. Why it is a role and not a second server is in [ADR 0025](../decisions/0025-cortex-cloud-server.md), with the
whole design.

Only the role is built. Cortex listens on `127.0.0.1`, has no sign-in, serves no web app, and no runner can connect to
it. So today it can be tried and built on, not hosted.

## How it works

### Starting it

`apps/cortex` calls `runServer` (`apps/server/src/run.ts`) with `brandEnv("ROLE")=cortex`; the server started any other
way with that variable behaves the same. `config.ts` gives the role its own defaults: port 4319, data dir
`~/.<id>-cortex`, no web app. It refuses `brandEnv("BIND")=private`. The folders where other roles look for the user's
skills, sessions and T3 Code (`cloudHomes`) point inside the data dir at one that is never made, so that whatever is
on the host isn't taken for the user's.

`pnpm sandbox --cortex` runs one beside the sandbox's board, with a throwaway data dir and a free port.

### What needs a runner

Anything that uses the user's own computer answers `NEEDS_RUNNER` (HTTP 409), and the message names what was asked
for: "Starting an agent session needs a runner. …". REST and MCP give the same answer, because it comes from below both:

| Where | What it refuses |
| ----- | --------------- |
| Integrations (`CLOUD_STANDS` in `integrations/cortex.ts`) | Sessions, T3 Code, terminals, transcripts, plan limits, agent apps and their models, connecting a machine, an epic's integration branch, proposing a checklist |
| Services | Local review rounds, ticket imports, attaching images by path (`update_step`), giving a project a folder, accepting a suggested change to a skill, automations that start an agent, a command or a script |
| A few routes (`http/cortex.ts`) | What reaches the computer by neither: browsing folders, installing skills, testing a script, the local review prompt, running Orchestrate |
| MCP tools (`mcp/cortexTools.ts`) | `start_task_thread`, `message_task_thread`, `get_session_transcript`, `start_review` and `draft_automation`, before their own checks, which would blame T3 Code or the task, or promise a Preview that never runs |

`CLOUD_STANDS` lists every method of `Integrations`, so a new one doesn't compile until it says whether it works in the
cloud. Below it, `withoutComputer` replaces everything that starts a process for a project (agents, shells, scripts,
terminals, git) with the same refusal, so a path the table misses finds nothing to run. The backup alone keeps a git,
for its clone in the data dir.

What only changes the board or asks a git host keeps working: PR state and merging, GitHub issue and milestone
imports, recurring tasks, auto-archive, digests, notifications and backups. Those read GitHub through a `gh` on the
host, so they need one that is logged in.

Some things are quietly off rather than refused, since nobody asked for them: auto-review opens no round when a task
moves to Review, and results don't ask an agent to link its own session, to attach screenshots (the instructions
say to put them in the PR) or to have the user choose an epic's delivery, since an integration branch can't be made.

The review and planning skills aren't offered for [suggested changes](suggestions.md) either, since accepting one saves
a skill file. The prompts of custom automations are, as they are stored on the board.

`get_task` lists a task's images by URL (`/api/attachments/<id>`) rather than by a path the agent can't open.

### Sail

An automation that starts an agent, a command or a script is blocked, with the reason on its row. It can't be switched
on, and it isn't listed under **Needs you**, since nothing the user can set up unblocks it. `runsWithoutComputer`
(`sail/placement.ts`) tells the two kinds apart. A custom automation
can still be imported over REST and comes in in Preview as on a board, but it records nothing. The digest works without an agent, so it can be switched on; set to be
written by one, it comes out plain and its note says why.

### After a restart

What a runner did while the server was down is unknown, so nothing about runners is counted from before the start. The
waits (whether held tasks can be judged yet, a start nobody answered, a silent job, the next try of a route) are in
memory and begin when the process does ([Fleet](fleet.md#after-a-restart)).

### Projects by repository

A project has a `repository`: the address of its git repository, `github.com/owner/repo`, beside its folder. Any form
of a git remote, the repository's web page or the address itself gives the same one, in lower case
(`repositoryAddressOf` in contracts). A path isn't one, and is refused.

The REST project routes take and return it, and the MCP tools take it as `repository` (and `moveToRepository` in
`update_task`). How a project is found:

| | On a board | In Cortex |
| - | ---------- | --------- |
| Key | The folder. Two projects may share a repository | The repository. A second project of one is a `CONFLICT`; an archived one comes back instead |
| `projectId` | Wins | Wins |
| `workspacePath` | Wins over the repository | Ignored beside a repository. Alone it is `NEEDS_RUNNER`, saying what to pass |
| `repository` | Used when no folder matches. If several projects share it, the call is refused and lists them | Finds the project |
| Neither matches, on a write that may create | A project with the folder, and the address if given | A project named after the repository |

A project with no repository, such as General, works in both.

Backups match projects between boards by the same address, so a machine's tasks can be imported into Cortex and the
other way round. A local review round still waiting for its reviewer is left behind, as it would hold the PR back for good. A whole board's backup is refused if its projects have folders or share a repository
(`assertCloudDump`): they would come back in lanes no agent could name. Cortex restores its own backups.

On a board the address fills itself in: `integrations/repositoryAddresses.ts` runs `git remote get-url origin` in each
project folder that has none, when the board starts and when a project is added, moved or cleared. It never replaces an
address that is there. Moving a project to another folder clears the address, unless the same change gives one, so that it is
read again. A folder with no usable `origin` is asked once per start. With the pollers off nothing is read.

The web app doesn't show the address yet.

## Decisions

- **`NEEDS_RUNNER` is a 409, not a 501.** A proxy or browser may cache a 501, and what is refused today works once a
  runner can do it.
- **A shared repository is never guessed at.** On a board with two folders of one repository, picking the first would
  file tasks in the wrong lane without anyone noticing. The refusal lists both ids.
- **The address column isn't unique.** A board allows what Cortex doesn't, and both run the same migrations. Cortex's
  rule is in `services/projects.ts`.
- **A workspace path isn't turned into a repository.** The server can't read the folder, and the agent can: one
  command gives it the address.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Check the role in each route and tool | Every new route would have to remember to, and a timer has no route |
| Leave the local features in and let them fail | "git: not found" doesn't say what to do, and a script would run on the cloud host |
| Match two checkouts by folder name | Forks and generic names (`app`, `web`) would merge projects that have nothing to do with each other |

## Code map

| File | What it does |
| ---- | ------------ |
| `apps/cortex/src/main.ts` | Starts the server in the role |
| `apps/server/src/run.ts` | `runServer`: what every entrypoint runs |
| `apps/server/src/config.ts` | The role's port, data dir and `cloudHomes` |
| `apps/server/src/integrations/cortex.ts` | `CLOUD_STANDS`, `inTheCloud`, `withoutComputer` |
| `apps/server/src/http/cortex.ts` | The routes that refuse by themselves |
| `apps/server/src/mcp/cortexTools.ts` | `CORTEX_INSTRUCTIONS` and the tools that refuse |
| `apps/server/src/errors.ts` | `needsRunner` |
| `apps/server/src/services/projects.ts` | Finding a project by folder or repository |
| `apps/server/src/services/backup/restore.ts` | `assertCloudDump`: which backups Cortex restores |
| `apps/server/src/integrations/repositoryAddresses.ts` | Reads each folder's `origin` |
| `packages/contracts/src/repository.ts` | `repositoryAddressOf`, `repositoryName`, `remoteRepo` |
