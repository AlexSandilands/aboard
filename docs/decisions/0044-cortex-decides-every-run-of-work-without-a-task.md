# 0044 Cortex decides every run of work without a task, and Any machine picks one for each run

Status: Accepted. Recorded by #425: Orchestrate, which runs on one machine, reads another machine's work on a task with
its run tool `machine_status(task)` (the task's branches, what isn't pushed, uncommitted changes), in place of a check
agent on that machine (#411). The owner accepted that this may not be enough for every question Orchestrate asks; a
follow-up would be a decision of its own.

Applies to a [cloud server](0025-cortex-cloud-server.md) and its machines. Every server is a Cortex since [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md), on this computer
too, so it applies to every board.

Amends [0032](0032-work-without-a-task-runs-on-the-projects-machine.md) (who decides a schedule and other people's pull
requests, the ownership lists and their hand-off, whose clock a schedule goes by, who posts a review of someone else's
pull request) and [0039](0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md) ("work without a task
doesn't follow its project's Any machine"). Follows "Cortex is required" of
[0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md#cortex-is-required).

## Context

Three kinds of work belong to no task: Orchestrate's look over a project, a custom automation (on a schedule, or set off
by a task), and the review of other people's pull requests. 0032 made each piece one machine's from run to run: the
server gives it out in a list, a machine acts on nothing else, and moving it to another machine waits until the first has
said it let go and its log was read. Schedules and other people's pull requests were the machine's own Sail's "so they go
on while the server can't be reached". In a project whose tasks run on Any machine (0039), that work still waited for a
machine chosen for it.

0041 made Cortex required: with it out of reach there is no board on any computer, and 0042 has a machine keep no copy of
a task. The reason for a machine's own Sail is gone, and with it the need for one machine to own a piece of work. Picking
a machine for each run, while keeping 0032's single owner, would have run that hand-off at every run.

The outline was decided on #403 (Alex, 2026-12-15).

## Decision

### Cortex decides

- **Cortex's Sail decides every run of work without a task**: Orchestrate's look over a project, as before, a custom
  automation's schedule and its check script, a custom automation set off by a task, and other people's pull requests. It
  records the run and sends it to one machine as a job, as 0032 already sends Orchestrate. A machine's own Sail runs none
  of it.
- **A schedule goes by the board's time zone** (the board's setting), not by the machine's clock. Its slots are the same
  whichever machine runs them. A slot that is due while no machine can take it waits, and however many were missed, the
  latest runs once.
- **A slot at or before the last run's slot of the automation in the project never runs**, whatever its local time
  says. So a change of the board's time zone, or a schedule that a machine ran until this version, carries on from its
  last run and never repeats one; a run of an older key, by local time, counts by when it was recorded.
- **A check script runs on a machine as well**: the one this slot picks. Each item it prints is a run of its own, which
  picks its own machine.

### Where each run goes

- **The choice is the automation's, else the project's Runs on**: a scheduled automation's for the whole automation,
  Orchestrate's per project, as in 0032. Either can now be **Any machine**, and a project on Any machine is followed.
- **A named machine runs it, and is waited for** (0032): the run isn't recorded until it can take it.
- **Any machine picks per run**, as the run is recorded, with 0039's pick: only a machine that can do project work there
  now, with room by its limit across every board, not nearly full; then always on first, the most free slots, the most
  spare processor and memory, the name. For an agent, a machine whose own quiet hours or daily caps hold it now is
  passed over, since the run would wait for them. The run is fixed to that machine (`sent_to`), and the next run picks
  again.
- **An automation set off by a task runs where the task does**: its Run on, else the machine it ran on, else its
  project's. A task on Any machine that has no machine yet picks one for the run.
- **No go-ahead.** Cortex sends the job itself in the same step as it picks, so nothing else may start it: that step is
  the go-ahead, as a start the user makes from the board is in 0039. A machine that can't be reached fails the run as any
  job does, and the next slot picks again.
- **With nothing to pick, the work waits** with no run recorded, and the Sail page says why.

### Other people's pull requests

- **Cortex reads them, and posts what Sail decided, with its GitHub App** (0034), as it reads and merges the pull
  requests of tasks. The reviewing agent runs on the picked machine, on the pull request's branch, read-only, with the
  pull request tools of that machine's GitHub login.
- **Without the app on the repository, reading them fails**, as any failed read of them does: a failed run says why,
  once a day. Nothing reads them from a machine instead.

### The lists go

- **Cortex gives no machine any work without a task.** A machine's config lists none, and leaves every scheduled
  automation out. 0032's lists, their hand-off and `sail_work` go.
- **A machine that had some from before keeps it until it has let go**, as 0032's hand-off says: it took a config without
  it and its log was read to the end, so the runs it made are Cortex's before Cortex runs a slot. Nothing new is ever
  given, so what is left drains once; a machine removed lets go of all of it.

### What stays

- 0032's run tools (what a machine may ask for, for a run Cortex started there), who switches an automation on, the
  run key that names an instant for Orchestrate, and a machine's limits, quiet hours and daily caps, which the machine
  keeps by its own clock for every job it starts.

## Consequences

- While Cortex is out of reach no schedule runs. Its missed slots run once when it is back (0041's trade-off).
- On Any machine a command or script runs in whichever machine's checkout the run picked. One that keeps something in the
  checkout between runs needs a machine named for it.
- A review of someone else's pull request now shows as the app (`<slug>[bot]`), as the server's other reviews and merges
  do. Whether an app's approval counts toward a branch's required reviews is GitHub's rule.
- A schedule that ran on a machine in another time zone keeps its times but by the board's clock: a daily 9:00 means 9:00
  where the board is.
- The Sail page shows, on Any machine, the machine a run would pick now; each run in the history names the machine it
  was sent to.
- A new kind of work without a task needs no line in a machine's config: only a place to send its runs.

## Alternatives considered

| Option                                                                    | Why not chosen                                                                                           |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Keep the machine's own Sail for schedules and hand ownership on per run   | 0032's letting-go at every run, to keep a machine's Sail that Cortex being required leaves nothing to do |
| Pick a machine once for each automation and keep it while it is there     | A laptop that sleeps would hold the work; Any machine is for spreading it                                |
| Go by the clock of the machine a run lands on                             | Two machines in different zones would see different slots for one automation on Any machine              |
| Ask a picked machine for the go-ahead first                               | Nothing is handed over before the job: Cortex sends it once, to the machine it picked                    |
| Read other people's pull requests with a job on a machine without the app | A second path for every read and post, across a socket, for a case the app covers                        |
