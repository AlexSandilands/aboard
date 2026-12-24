# 0032 On a cloud board, work without a task runs on the project's machine, and one server acts on each piece of it

Status: Accepted. Amended by [0044](0044-cortex-decides-every-run-of-work-without-a-task.md): Cortex decides every
run of work without a task, schedules and other people's pull requests included, by the board's time zone; Any machine
picks a machine for each run; the ownership lists and their hand-off go. The standby its consequences name went with
held tasks in #401. With one machine connected, that one is every project's machine.

Applies to a [cloud server](0025-cortex-cloud-server.md) and its machines. Every server is a Cortex since [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md), on this computer
too, so it applies to every board.

Amends [0018](0018-run-tools-may-ask-the-board.md) (a run's board tools may be asked for from a machine),
[0029](0029-a-cloud-boards-pick-only-says-where.md) (where work without a task runs) and
[0030](0030-the-owner-approves-what-others-add.md) (who switches an automation on).

## Context

A cloud server starts no agent and runs no command. What belongs to a task runs on the machine holding that task. Three
things belong to none: Orchestrate's look over a project, a custom automation on a schedule (or one set off by a task
that is finished and back on the board), and the review of other people's pull requests. Nothing said which machine does
those, so they were refused.

They also start agents and scripts on the user's computers from a server on the internet, and agents are to write some
of them. Two servers have Sail, so two could act on the same schedule slot.

The outline was decided on #383.

## Decision

### Where it runs

- **The project's "Runs on" machine runs its work without a task.** A scheduled automation, and Orchestrate in each
  project, can name another. With neither, nothing runs, and the Sail page says **Choose a machine**. Nothing picks one.
- **An automation set off by a task runs on that task's machine**, and on the project's when the task names none.
- **A machine that can't run it now is waited for.** The work isn't recorded as a run, fails nothing and goes nowhere
  else. However many slots were missed, it runs once when the machine is back.
- **The machine's clock decides** schedules that run there and its quiet hours. It tells the board its time zone, so the
  board can show them.
- **The machine's limits apply** to everything that starts there, Orchestrate included, not the server's.
- **A command or script set up on the board needs no second switch on the machine.** Joining a machine is that consent.

### Who acts on it

- **Orchestrate is decided by the cloud server**, which alone sees the whole project, and its agent runs on the machine
  as a job. A schedule and other people's pull requests are the machine's own Sail's, so they go on while the server
  can't be reached.
- **Ownership is per automation and project, and is given out by the server.** It sends each machine the list of what is
  its. A machine acts on nothing without a task that isn't on its list.
- **The server never gives a piece of work to a second machine while the first may still act on it.** When the choice
  changes, the first machine has to say it took a list without it, in an answer that also has the last of its log. Only
  then does the second get it, with the runs the first made. A first machine that can't be reached is waited for. Removing it ends
  the wait.
- **A task's event belongs to whoever has the task**: its machine while it holds it, the server otherwise. A machine's
  log is read to its end before a task is the server's again, so both know what was done.
- **A run's key means the same on both sides.** It names the board's project id, and Orchestrate's names an
  instant, not a local time, so neither a time zone changed on the server nor the machine's own makes one recur.

### What a machine may ask for

- **A machine may call the board tools of a run the server started there**, and the server runs the tool. What the run may do is
  worked out on the server from its own record of the run: it is Orchestrate's, for that project, on the machine asking,
  and still going. The machine sends the run's id, a tool's name and its arguments, and nothing it says widens that.
- **Once the run has ended, every call is refused.** The same goes for a run on another machine.
- **Pull requests and CI are read with the machine's own GitHub login.** The server has none to lend. A rerun of failed
  jobs keeps its rules, which the machine checks.
- **A review of someone else's pull request is posted by the machine.** What needs the owner goes to the server in the
  machine's log, and the server makes the hand-off task and the notification, as it has the board.

### Who switches an automation on

- **Any agent may write an automation, and it is saved off.** Off runs nothing at all, a check script included, which
  Preview would run. Whatever the caller asks, creating one never switches it on.
- **Only the owner's yes switches it on**: by hand, signed in, or passed on by the connector, with a tool no other credential
  is offered.
- **The yes is for what was read.** It names a version that covers the trigger, the whole command, script or prompt, the tools it
  may use, its settings, the projects and the machine. If any changed since, it is refused. The board keeps who said
  yes, how and when.
- **An agent's change to an automation that is on waits beside it** until it gets a yes of its own. Until then the one
  that is on runs as it was. One that is off and was never on is changed in place.
- **One that couldn't work can't be switched on**: with an empty tool slot or a variable without a value. One that brings
  a skill can't be saved at all, as a skill is a file on a computer.
- **The rest of Sail's settings stay the owner's.** Every other credential is refused there, and no tool switches one off.

## Consequences

- A machine that is switched off keeps its schedules until it is back or removed, even after another was chosen. The
  page says which machine is waited for.
- A change of machine takes a moment while both are online. A slot that falls in it runs after it.
- A schedule moved to a machine in another time zone can skip or delay a slot, and never runs the same one twice. Its
  slots are known by the local time, so one that runs every few minutes or hours and moves west stays quiet until the new
  clock has passed the last slot the old one ran: up to the hours between the two.
- Orchestrate needs the server, the machine and the connection between them. When the connection drops its tools fail
  until it is back, and the run ends by its own timeout. (The machine's standby Orchestrate this once named was removed
  in #401.)
- A connector that lies about a yes can run a command on the user's computers. That is the trust 0030 already gives it,
  and the reason it is a kind of device of its own.
- A new kind of work without a task needs a line in the list a machine gets, and an answer here for who decides it.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| A machine chosen for the whole board | Projects live on different machines, and 0029 already has one per project |
| Let any machine that is online take a slot | It would run in the wrong checkout, and two could take it |
| Decide schedules on the server and send each as a job | Nothing would run while the server is away, and a machine's quiet hours would be in the server's time |
| Give a machine's work away once it has been silent for a while | It may be awake without a connection, and a script run twice can't be taken back |
| Let Orchestrate's agent use the machine's own board tools | It sees only the tasks that machine holds |
| Give the machine a token for Orchestrate's tools | It would outlive the run, and be one more secret on the machine |
| Save an agent's automation in Preview, as an import at home | Preview runs the check script for real |
| Let a yes to a task cover the automations it made | Nobody read them |
