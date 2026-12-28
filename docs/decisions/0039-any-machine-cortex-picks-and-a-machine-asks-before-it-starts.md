# 0039 On a cloud board a task can run on any machine: the board picks one when it starts, and the machine asks before it does

Status: Accepted. Amended by [0044](0044-cortex-decides-every-run-of-work-without-a-task.md): work without a task
follows Any machine too, with a pick for each run and no go-ahead. Extended by
[0054](0054-a-task-can-run-on-some-machines-or-on-any-but-some.md): a list can keep the pick to some machines. Superseded in part by what was built: the pick holds,
but a machine doesn't ask before it starts, and silence alone never makes the board pick again while the hold stands (a
release clears the pick, and a later start on Any machine picks afresh). Every pick was sent with its start, so the
go-ahead was given the moment the task was picked and the board never waited for a question. #420 deleted what could
never run, and recorded it as the decision: the go-ahead, the re-pick after five silent minutes, the list of machines a
task was lost from, and the `goAhead` capability (with it the rule that a machine too old to ask is never picked). A hand-over
that fails or is cut short before the task is placed is picked again on the next pass (`machinePicks.failed`). A
picked machine that goes quiet keeps the task, as any machine does ([0028](0028-a-lost-machines-tasks-are-reassigned-by-hand.md)):
the user reassigns or takes it back. The sections "Never started twice" and "Picking again" no longer hold

Applies to a [cloud server](0025-cortex-cloud-server.md) and its machines. Every server is a Cortex since [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md), on this computer
too, so it applies to every board.

Amends [0029](0029-a-cloud-boards-pick-only-says-where.md) ("nothing picks a machine for the user", "there is no
fallback"), [0028](0028-a-lost-machines-tasks-are-reassigned-by-hand.md) (a lost machine's tasks that haven't started)
and [0030](0030-the-owner-approves-what-others-add.md) (what an approval covers of the machine).

## Context

On a cloud board every task needs a machine (0029). Somebody with a desktop, a laptop and a small server mostly doesn't
care which one runs a task, only that it runs: today they pin each project to one machine, and the others sit idle while
its tasks queue, or a task waits for hours for a laptop that went to sleep.

The board already knows most of what a choice needs: whether a machine is ready (`machineWait`), and how many more tasks
it can start (`machineRoom`, across every board of the server since 0038). It doesn't know how loaded the computer is,
or whether it is the kind that is usually on.

The hard part is a machine that goes quiet. Once a task is handed to it, the board can't see whether its Sail started an
agent: a silent laptop may be asleep, or working with its network down. Giving the task to another machine then could
start it twice, which is why 0028 waits for the user. A renewable lease, which 0028 turned down, would stop agents
whenever the network does.

The outline was decided on #362, from T3 Code's load balancer: skip a computer that is nearly out of processor or memory,
prefer ones that are always on, and look again just before sending.

## Decision

### The choice

- **Any machine is a choice of where tasks run**, beside a machine: for a project, for an epic, and for one task. The
  task's own choice wins, then its epic's, then its project's. An epic's choice is new, and takes the same values as a
  project's: a machine, Any machine, or none, so the next one down decides.
- **A task pinned to one machine is as before** (0029): only that machine runs it, and it waits for it.
- **Only the user chooses Any machine**, as a machine (0029): an agent passes on the user's word and never decides it.

### The pick

- **The board picks when the task is about to go**: when Sail hands it over, and when the user starts a thread or a
  session on it from the board. Not before, so a task waiting in Planned can still go anywhere.
- **Only a machine that could take a pinned task now** is picked: ready by `machineWait`, with room by its limit across
  every board, and new enough to ask for the go-ahead (below).
- **It skips a machine that is nearly full**: its processor 95% busy or more, or 5% of its memory or less free.
- **It prefers, in order**: a machine that is always on to one that is often offline; then the most free slots; then
  the most spare processor and memory; then the name. A reading that is stale, or missing, loses ties and never skips a
  machine.
- **It looks again just before the hand-over**, with the latest readings and counting the tasks already on their way,
  so two starts at once don't both take the last slot.
- **With no machine to pick, the task waits in Planned** and says why, with no failed run, and goes once one can take it.
- **Each pick, and its reason, is in the task's Logbook.** The pick is not a choice: it is not saved as the task's
  machine, and the task's setting still says Any machine.

### Never started twice

No longer holds: see Status.

- **A machine asks the board for the go-ahead right before it first starts a task it was picked for**, and doesn't start
  without it. The board says yes only while the machine still holds the task, and then counts the task as started there.
- **The board gives the go-ahead or picks again, never both.** Both are decided in one write, so whichever comes first
  wins. A machine that hears no answer doesn't start, and asks again: once given, the yes is given again to the same
  machine.
- **A start the user makes from the board needs no question**: the board picks and starts it in one step, and that is
  the go-ahead.
- **Only the first start asks.** Once an agent started, the task is the machine's as any held task is (0016, 0028).
- **A machine too old to ask is never picked.**

### Picking again

No longer holds: see Status.

- **A picked machine the board hasn't heard from for five minutes** (`DISCONNECT_AFTER_MS`, 0028) before it asked for the
  go-ahead loses the task. The board takes it back at once, without the machine, and leaves it in Planned with its Sail
  flag as it was, for the next pass to pick another machine. A machine that is only busy keeps it.
- **The machine that lost it drops its copy** when it is back (0028's give-up). Its question for the go-ahead is
  refused, so its Sail never starts it.
- **A task that got its go-ahead isn't picked again.** A disconnect flags it and turns its Sail off, as 0028 says.

### What machines report

- **With its heartbeat, every minute, a machine sends how busy its processor is, how many it has, and its free and total
  memory**, and how many more tasks each board's store there can start, by its own clock (quiet hours, daily caps,
  pause, agents still at work), within its turn of the machine's limit. Each board reads its own store's. The board keeps the time it received them: two machines' clocks are never compared.
- **Always on or often offline is the board's to work out** from when it heard from the machine: often offline when it
  was heard from for less than 22 of 24 hours on two of the last three days. Time the board itself wasn't running
  doesn't count against a machine. Until there are two such days, a machine counts as always on.

### Approval

- **Any machine is part of what the owner approves**, as a machine is (0030). The pick, and a pick after a machine was
  lost, change nothing that was approved. A change of the task's, its epic's or its project's choice by anyone but the
  owner takes the approval back.

## Consequences

- 0029's "nothing picks a machine for the user" and "there is no fallback" hold for a task pinned to one machine. 0028's
  "nothing takes over by itself" holds for a task that has started.
- A task can run on a machine nobody named. The panel, `get_task` and the Logbook say which machine and why.
- A picked task that is lost before it started leaves no branch behind: nothing ran. A machine that comes back still
  has its copy until it gives it up, and the board doesn't hand it that task again before.
- Work without a task (0032) doesn't follow its project's Any machine: it stays one machine's from run to run, so it
  waits for a machine chosen for it, and its Sail page says so. Picking a machine for it is left for a decision of its
  own. (Since [0044](0044-cortex-decides-every-run-of-work-without-a-task.md) it does, a pick for each run.)
- The heartbeat says more, so the board can't keep a reading for a machine that only answers its calls (an older one):
  its reading is missing, which loses ties.
- Preferring a machine for some work (a GPU, a weaker laptop to spare) needs a decision of its own.

## Alternatives considered

| Option                                                   | Why not chosen                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Pick when the task is planned, and save it as its machine | The machine would be chosen hours before the start, by readings that no longer hold               |
| Re-pick a task its machine started                       | The silent machine may still be at work on it: two agents on one task (0028)                      |
| A lease the machine renews while it holds the task       | 0028 turned it down: it would stop agents whenever the network does                               |
| Trust the machine's Sail run to reach the board          | A run reaches the board only when the machine is reachable, which is the case that matters        |
| Let a machine without the go-ahead start, as before      | It can't tell a task it was picked for from one the board has since given to another              |
| Count running tasks only, like T3 Code's balancer        | Free slots already say it, by the limit the user set for each machine and across every board      |
