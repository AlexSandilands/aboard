# 0023 Picking a machine in the task's panel hands the task over at once

Status: Accepted. Superseded by [0042](0042-runners-pass-every-call-through-to-cortex.md) (#405) for a Cortex, and retired with the board role by [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md) (#401): on a
Cortex, the only server, a pick in the panel only says where the task runs ([0029](0029-a-cloud-boards-pick-only-says-where.md)), and
starting work records the machine it runs on and hands no copy over

Narrows [0020](0020-code-location-and-session-location.md), which rejected "hand the task over when the machine is
picked". That still holds for the hand-off window; it no longer holds for the task panel.

Amended by [0029](0029-a-cloud-boards-pick-only-says-where.md) for a cloud server, where a pick only says where the task runs.

## Context

A task's Run on was only a saved choice: the board kept the task until a session launched on it or Autopilot's Start
planned started it. Pull back, in the same chip, is a real transfer. So a task made on engine, pulled back and then set
to run on Engine again (#334, #336) read "Run on Engine" while the board held it, and an agent on engine was refused
every change to it. Nothing in the panel said so, and nothing there could undo the pull-back.

ADR 0020's reason against handing over on a pick is the hand-off window's: there the pick is part of a launch, and
closing the window without launching would leave the task on the machine for a session that never ran. The panel has no
launch to wait for. Picking a machine there is the whole action.

## Decision

- **A pick in the task panel's Run on chip saves the choice and hands the task over**, in one request:
  `PUT /api/tasks/:id/run-on {runOn, handOver: true}`. A pick that opens Set up does so once the folder is there.
- **The hand-off window's pick is still only saved**, and its launch hands the task over (ADR 0020). It leaves the flag
  out, and so does any other caller that wants the choice alone.
- **It goes where the pick resolves to.** Project default hands the task over when the project's default is a machine.
  Changing a project's Runs on hands nothing over: it is a default for many tasks, not a choice about one.
- **A hand-over that fails keeps the choice.** The error says why and that the board still holds the task. Picking the
  same machine again tries again, so a task set to a machine earlier is handed over the same way.
- **A flagged task takes what it blocks along**, as when Autopilot starts it. If it is Planned, the machine's Autopilot
  may start it at once.
- **One hand-over of a task at a time.** A launch, a pick and Autopilot's start refuse or leave alone a task already on
  its way: the second would reach the machine too, and undoing it would take the copy the board holds.
- **A held task moves only by Pull back**, as before, even when it hasn't started.

## Consequences

- Pull back and picking the machine are opposites, so the panel can undo either.
- A task can be held by a machine in Backlog or Planned with no session there. The panel says "not started yet", and
  only that machine changes the task from then on, with the board's edits passed on to it.
- The pick takes as long as a hand-over (a few requests), so the chip says "Handing over to engine…" meanwhile.
- A task can still be set to a machine and held by the board: picked in the hand-off window, set by its project's
  default, or after a hand-over that failed. The chip's tooltip, `get_task` and the runner's refusal say that the board
  holds it and how to hand it over.

## Alternatives considered

| Option                                                  | Why not chosen                                                                            |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Only make the panel say who holds the task              | It explains the refusal but leaves the user no way to hand the task back without a launch |
| A separate "Hand over now" action                       | Two steps for one intent, and the pick alone would keep looking like it had done it       |
| Hand over on every save of Run on                       | The hand-off window saves its pick too, and may be closed without launching (ADR 0020)    |
| Undo the choice when the hand-over fails                | The machine is often only away for a while; the choice is still what the user wants       |
| Switch a held, unstarted task's machine from the menu   | Pull back already does it, and a switch would hide that the task is taken back first      |
