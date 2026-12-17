# 0025 A cloud server is a role of the same server, and what needs a computer waits for a runner

Status: Accepted. Sign-in and devices are built in [0026](0026-cortex-sign-in-and-devices.md), and the
connection from runners, with the opt-in for a board to listen on the user's network, in [0027](0027-runners-connect-outward.md).
Amended by [0033](0033-a-server-holds-several-boards.md): one process holds several boards, and by
[0035](0035-any-mcp-app-connects-after-the-owners-sign-in.md): the server, not WorkOS, signs the connector in, for any MCP app, and by
[0037](0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md): a computer's board can be moved to it.
"Local boards stay" is superseded by [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md): Cortex is the only server, and every computer, its own included, is a
runner of it. Moving a computer's board to it went with the board role in #401; old boards come in by
[0045](0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)

Records the design of Cortex (epic #357, design task #334). Amends no ADR yet: [0003](0003-localhost-guard.md) and
[0015](0015-machine-api-auth.md) hold for the new role too, until the ADRs named under
[What later ADRs change](#what-later-adrs-change) are written.

## Context

A board lives in one process on one computer. While that computer sleeps there is no board: nothing to open from a
phone, nothing for an agent elsewhere to write to, and nobody to say what an always-on machine should run next. The
[Fleet](../features/fleet.md) moves the work to other machines but leaves the board at home.

The answer is an optional server in the cloud, called Cortex, that holds a board. A second implementation would drift
from the first, and a cloud host lacks what much of the server takes for granted: the user's folders, terminals,
command-line agents and logins.

## Decision

### One server, one protocol

- **Every client talks to a server over one protocol**: the web app, the desktop app, agents over MCP, and runners.
  The server may be on this computer, on another one, or in the cloud. A client doesn't need a second way to talk to
  the cloud.
- **Cortex is a role, not a fork.** `ServerRole` is `board`, `runner` or `cortex`. `apps/cortex` is a thin package
  that starts `apps/server`'s code in that role and holds no rules of its own.
- **Each board lives on exactly one server.** Moving a board is copying it to another server. A cloud board opened
  without a connection is read-only.
- **Local boards stay.** Cortex is optional. The local server listens on this computer only, unless the user opts in to
  the tailnet or LAN, so that a board at home can have runners on other machines. Those runners use the same protocol
  they use for Cortex. The trade-off is accepted: with that computer off there is no board, and who needs it always on
  uses Cortex.

### What needs a computer needs a runner

- **In the cortex role everything that uses the server's own computer is off**: agent sessions, terminals, worktrees,
  headless agent runs, hand-off launches, local review, shell commands and scripts, and reading project folders. Asking for
  one answers `NEEDS_RUNNER`, with a sentence saying what needs it, in the API and over MCP alike. It never answers
  as if the feature had been tried and failed.
- **It is off at the root, not only at the door.** The process has no way to start an agent, a shell or git in a project
  folder in this role, so a route or a timer that is missed finds nothing to run.
- **A new integration says where it stands.** Each method of `Integrations` is listed as working in the cloud or as
  needing a runner (`apps/server/src/integrations/cortex.ts`), and leaving one out doesn't compile.
- **Nothing rules out Cortex as a runner later.** What is off is off by role, in a few places, and not by removing code.

### Projects are keyed by repository

- **A project has a repository address** (`github.com/owner/repo`) beside its folder. The folder stays the key on a
  board, where two projects may share a repository (a monorepo's packages, two clones) and some have none.
- **Cortex keys projects by the address**: one project per repository, and no folder. An agent names its project by
  the repository, since the server can't look inside the agent's folder.

### Storage

- **SQLite on a volume**, with Litestream copying it off the host. All SQL stays in the DB layer, so Postgres
  stays possible. It is worth it only if Cortex ever has more than one user.
- **Timers about runners start again when the server does.** What a server missed while it was down says nothing about a
  runner, so no wait, silence or timeout is counted from before the start.

### Runners of a cloud board

- **Each machine runs one background service**: a local server and a runner, each of which can be switched off. It opens
  the connection to Cortex itself and opens it again when it drops. Nothing has to reach the machine.
- **A task is assigned to a machine by name**, and a machine is sent only its own tasks. Balancing load
  comes later, if at all.
- **A heartbeat every minute; disconnected after five.** A disconnect raises an attention flag and switches Sail off
  for that machine's task. No other machine takes it over: the user reassigns it.

### People, credentials and approval

- **One owner, and a credential per device** that can be revoked by itself.
- **WorkOS AuthKit signs the owner in** (passkey, with an email code for recovery) and signs in Claude's connector.
  Runner credentials are Cortex's own.
- **A public address from the host** (Railway first), with no tunnel.
- **A task made through Claude's connector waits for approval.** The connector approves one with a separate tool, on the
  owner's spoken yes, and the approval records where it came from. Editing an approved task cancels the approval.
- **The connector has the main tools**, `merge_task_pr` and the Sail and model-tier fields included, but not
  `get_session_transcript`, and two of its own: a machine's status, and stopping a running task. Adding, removing
  and revoking devices stays with the owner.
- **GitHub is a GitHub App** from the start, made through the one-click manifest flow. No personal tokens.
- **A pre-release image has its own tag**, never `latest`.

## Built so far

The role, `NEEDS_RUNNER`, the repository address and Cortex's key are built with this ADR (#339):
[Cortex](../features/cortex.md). The rest is decided and not built. Until sign-in exists (#341) Cortex listens on
`127.0.0.1` only, and refuses to start otherwise.

## What later ADRs change

- **[0015](0015-machine-api-auth.md), that the board calls the runner and a runner never calls out**
  ("A runner never dials out" in [Fleet](../features/fleet.md)). The first step of #343 is an ADR that supersedes that rule with an outgoing
  connection from the runner, carrying the same Fleet calls. Until it is accepted the rule holds, and no machine can
  connect to a Cortex.
- **[0003](0003-localhost-guard.md), localhost only.** #341 adds a guard for the cortex role, where every route needs
  a signed-in session or a device credential. A local board keeps 0003 as it is until the user can open it to the tailnet
  or LAN ([One server, one protocol](#one-server-one-protocol)). That opt-in has no task yet. It needs an ADR of its own
  that amends 0003 and says how callers are authenticated: `config.ts` refuses to listen wider on a board because
  nothing would.

## Consequences

- One codebase and one version cover the app, the runner and the cloud server, and a fix to the board's rules
  reaches all three.
- A change that touches the server's own computer (a folder, a process, a login) has to say what it does in the cortex
  role. Reading `project.workspaceRoot` is not enough: it is null there.
- Until runners connect, a Cortex holds and plans work but starts none. Sail's automations that start agents
  or commands don't run there; those that only change the board do.
- A board copied to Cortex from a computer brings folders, and projects that share a repository or have none recorded,
  which Cortex can't hold. Copying (#349) has to settle those. Until then Cortex refuses to restore such a backup.

## Alternatives considered

| Option                                                              | Why not chosen                                                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| A separate cloud server with its own API                            | Two implementations of every rule, and every client would need to know both                       |
| Sync between boards, with several in charge                         | Conflicts in plans and statuses that nobody can settle. [0016](0016-held-tasks-single-writer.md) already rejected two writers |
| Leave local features in, and let them fail                          | "git: not found" or a dead session says nothing about what to do, and a script could run on the cloud host |
| A time-limited hold, with any free runner taking over a lost task   | Two machines could work on one task after a short network drop                                     |
| Postgres from the start                                             | A second dialect to test, for one user                                                             |
