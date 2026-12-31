# 0030 On a cloud board nothing starts on a task the owner hasn't approved

Status: Accepted. Amended by [0037](0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md): the tasks of a board
the owner moves to the cloud count as approved by the move. Amended by
[0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md): Any machine is approved as a machine is.
Since #401 no board moves to Cortex: tasks brought in from an old board's folder ([0045](0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)) count as approved in
the same way (`how: "moved"`), and a board file keeps its approvals as they were. Every server is a Cortex, and with `local`
sign-in a caller on its computer is the owner ([0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)).
Amended by [0056](0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md): an agent on a machine the owner allowed it for passes on a yes too.
Amended by [0061](0061-one-list-of-commands-and-a-yes-on-the-board.md): a command may change what tasks are started with, and an agent's waits for the owner's yes.
Amended by [0046](0046-machine-trust-is-a-property-of-its-credential.md): the owner gives each machine a trust level on
its credential, which can approve its agents' tasks (approving a source once, turned down below, for a machine), and
turning Sail on for a task or moving it to Planned approves it as a start does; there is still no Approve button.
Amended by #421 and #425, recording decisions made on tasks:
- **With `local` sign-in, every caller on this computer that brings no credential is the owner**, its agents too, as
  #E8 decided: their tasks are approved and their calls count as the owner's. A caller that sends a credential is held to
  that credential. What decides what a task is started with (`OWNERS_WRITES`) is still
  written only from a page of the server.
- **"Only the owner starts a thread" is narrowed to who may.** On Cortex, `start_task_thread` and `message_task_thread`
  pass three checks. The user must have let agents start threads (`agentT3Threads`, off by default; a Sail run's agent
  needs no opt-in). The caller must be allowed (`threadCallerRefusal`): the owner, a Sail run, this computer's runner
  (`self`), or a machine at Trusted or Full trust for a thread on that machine only; a machine at Ask, an agent of
  another machine and a credential added by hand (`client`) are refused. And the task must be approved, as for any
  start. A connected app is never offered either tool (`LEFT_OUT_OF_CONNECTOR`). Starting a planning or project thread
  from the board was removed (#E16).
- **What the owner brings in is approved as the owner brings it** (`approvalsFor`, `oldBoards/fit.ts`). Only the owner
  can bring boards in, and anyone else would bring only tasks that wait. First an approval another server's Trusted
  machine gave is dropped (`keptApproval`): no trust setting here could take it back. Every other approval the task
  brings is kept. Then, from an old board server's folder or file (`approved`), a task with no kept approval is approved
  by the owner who brought it (`how: "moved"`), as the old board had no gate, except one made from an email, which
  waits. From a file exported by another Cortex (`exactly`) nothing is added: a task waiting there, or whose Trusted
  approval was dropped, waits here.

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
- **The yes is for what was read.** It names the version of the task that was shown, and is refused if that has changed. Until the task starts, a change by anyone else to its title, description, plan, project,
  target branch or machine takes the approval back. Progress, notes, labels and the model tier don't. Once it has started, nothing its agent does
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
