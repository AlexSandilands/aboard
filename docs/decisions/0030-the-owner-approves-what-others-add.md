# 0030 On a cloud board nothing starts on a task the owner hasn't approved

Status: Accepted. Amended by [0037](0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md): the tasks of a board
the owner moves to the cloud count as approved by the move. Amended by
[0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md): Any machine is approved as a machine is.
Since #401 no board moves to Cortex: tasks brought in from an old board's folder ([0045](0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)) count as approved in
the same way (`how: "moved"`), and a board file keeps its approvals as they were. Every server is a Cortex, and with `local`
sign-in a caller on its computer is the owner ([0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)).
Amended by [0046](0046-machine-trust-is-a-property-of-its-credential.md): the owner gives each machine a trust level on
its credential, which can approve its agents' tasks (approving a source once, turned down below, for a machine), and
turning Sail on for a task or moving it to Planned approves it as a start does; there is still no Approve button.
Amended by #421 and #425, recording decisions made on tasks:
- **With `local` sign-in, every caller on this computer is the owner**, its agents too, as #E8 decided: their tasks are
  approved and their calls count as the owner's. What decides what a task is started with (`OWNERS_WRITES`) is still
  written only from a page of the server.
- **"Only the owner starts a thread" is narrowed to who may.** On Cortex, `start_task_thread` and `message_task_thread`
  are open to the owner, Sail's runs and this computer's runner (`self`), and to a machine at Trusted or Full trust for a
  thread on that machine only. A machine at Ask, a credential added by hand (`client`) and a connected app are refused
  (`threadCallerRefusal`). Starting a planning or project thread from the board was removed (#E16).
- **An owner's import approves every task in the file.** Bringing in a board file is the owner's alone, so it counts as
  approval of each task, as moving a board did (`how: "moved"`). A file another server made keeps its own approvals,
  never another server's Trusted-machine ones, which no setting here could take back.

Applies to a [cloud server](0025-cortex-cloud-server.md) and its machines. Every server is a Cortex since [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md), on this computer
too, so it applies to every board.

## Context

A cloud board takes tasks from more places than the user's own agents: the assistant they talk to, agents on several
machines, imports, and text that began as someone's email. Sail starts agents on the user's computers by itself. The
flag that allows it can be set by any agent, once told to, so a task written from a hostile email could be flagged and run by
the same agent that read it. The actor name an agent gives is free text, so it proves nothing.

## Decision

- **Approval is a yes of its own.** Sail starts a task only when it is flagged and approved. Neither stands in for the
  other.
- **Where a task came from is the credential that made it.** A task the owner makes in a signed-in browser is approved
  by that. Any other waits: an agent's, the connector's, a machine's, an automation's, an import's. One made from an
  email waits whoever makes it.
- **Only the owner approves, in two ways.** Starting an agent on it from the board approves and starts in one click.
  The connector passes on a spoken yes with a tool no other credential is offered.
- **The yes is for what was read.** It names the version of the task that was shown, and is refused if that has changed. Until the task starts, a change by anyone else to its title, description, plan, project
  or machine takes the approval back. Progress, notes, labels and the model tier don't. Once it has started, nothing its agent does
  takes it back. A start is an agent at work on a machine: a task somebody only moved to In Progress, or that only waits
  on its machine, hasn't started.
- **Only the owner starts a thread.** Whoever starts one writes its first message, which no approval of the task covers.
  Others can only have an approved task go to the machine it is set to run on, as Sail does.
- **Only the owner changes what a start is made of**: the settings with the hand-offs' prompts, Sail, the machines, a
  project's repository and checks. An approval covers none of them, so a program's credential can only read them.
- **The check is in the services**, below REST, MCP and Sail, and a machine makes it again for the tasks it holds.
- **Tasks from before the gate count as approved.**

## Consequences

- Any agent can still add and flag tasks, which pile up until the owner looks. The board has a filter for them, and
  there is no alert for each.
- An agent that improves an approved plan before the start sends the task back for approval.
- The connector is trusted to have heard the yes. Its credential can approve anything, so it is a device kind of its own.
- An app signed in as a `client` can't be a full front end for the board: it can't change its settings.
- A new way to start work has to ask `approvals.start`, and one that changes tasks for someone has to say who that is.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Let the Sail flag be the approval | Agents set it, and it says nothing about what the task said at the time |
| Trust the actor name or `created_by` | Anyone can type it |
| An Approve button on the board | One more click before every start, and the start already says yes |
| Approve a source once, such as one agent | That agent also reads email, web pages and issues, so its tasks are only as safe as what it read |
| Hold back the tasks themselves until approved | Agents would lose the cheap backlog, and the owner the place to read what is waiting |

## Amendment: automations agents write (#383)

Agents may write a custom automation on a cloud board, which was refused. It is held to the same yes as a task
([0032](0032-work-without-a-task-runs-on-the-projects-machine.md)): saved off, switched on by the owner or through the
connector, for the version that was read. An agent automation still acts on no task that isn't approved.

## Amendment: Any machine (#362)

The machine in what is approved is the choice, which may be **Any machine**, from the task, its epic or its project
([0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md)). The machine the board picks when the task
goes, and the one it picks after losing the first, are not a change: the owner approved letting the board pick. A change
of the choice at any of the three by anyone but the owner takes the approval back, as a change of machine does.
