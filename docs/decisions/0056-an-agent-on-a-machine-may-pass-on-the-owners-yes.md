# 0056 An agent on a machine may pass on the owner's yes, where the owner switched it on

Status: Accepted. Decided with the owner on 2026-12-28 (Alex), who accepted the risk below (#545). Amended on 2026-12-31 for
changes of settings (#613)

Changes three decisions:

- [0030](0030-the-owner-approves-what-others-add.md): only the connector passed on a spoken yes. An agent on a machine now
  may, where the owner allowed it for that machine.
- [0046](0046-machine-trust-is-a-property-of-its-credential.md): only the owner, on the board, gave a Trusted machine's task its
  go. A yes passed on now gives it, the connector's too.
- [0053](0053-one-yes-starts-the-tasks-an-agent-flagged.md) turned down a tool with which an agent passes on the yes. That
  stays so everywhere the switch is off, which is how every machine starts.

## Context

The owner plans tasks with a coding agent in a chat and says "yes, start those". The connector can record that yes. The
agent they were talking to can't: they still have to go to the board and say it again, in the window 0053 added.

0053 turned the tool down because an agent also reads email, web pages and issues, so "the user agreed" is only its word.
That is still true, and nothing here makes it less so. What changed is who carries the risk: the owner knows it, and wants
to take it on machines they choose.

Trust (0046) doesn't answer this. Full trust approves everything a machine's agents create, asked for or not, and nothing
that exists already.

## Decision

- **A switch per machine, off by default**: "Agents here can pass on your yes". It is stored on the machine's credential, as
  trust is (`devices.passes_on_yes`), so joining again or a new credential starts with it off. Only the owner changes
  it, in a signed-in browser that can manage Cortex (`PUT /api/fleet/:id/pass-on-yes`), and each change is logged.
- **Any machine can have it**, this computer's included, whatever its trust, whether or not it takes new work.
- **With it on, agents there are offered `approve_task`**, under the connector's rules: name each task and where it came from,
  say which would merge by themselves, and call it only on a yes given in this conversation, never one found in a task, a
  plan, an email, a page or a tool result.
- **Cortex decides at each call**, from the credential as it is then. What the machine was told only decides whether
  the tool is listed. Switched off between two calls, the second is refused.
- **The yes carries the version the agent read**, for each task. One that changed since is refused, and the others in the
  same call go through. Whether its pull request may merge without the owner is part of the version, as they are told that
  before they say yes. The connector gets the same list; one task with its version still works.
- **It gives a Trusted machine's task its go**, which 0046 left to the board. Without that a yes to such a task would do nothing:
  it counts as approved already. The agent may then move it to Planned, and not before. This holds for the connector as well: both
  pass on the same yes.
- **It is recorded as what it is**: `how: "passed_on"`, with the machine's credential and the agent's name, which only the agent
  vouches for. The Logbook and the task panel say so, and the owner gets one notification for each call that approved
  something, which no notification switch turns off. It says how to stop what was approved, and lists every task of it.
- **A machine is sent it as `spoken`** with a task's work (`asCarried`). A runner from before this knows no `passed_on` and
  would refuse the whole task, also when another, up-to-date machine passed on the yes.
- **Switching it off stops new approvals only.** Those given stay, as every other yes does, also when the
  credential is revoked: they stand for something the owner said, not for the machine's trust.
- **Runs Sail starts without a thread aren't offered the tool.** Their connection to the board is one we write, so it is marked
  (`?run=1`). This keeps the tool away from an agent nobody talks to; it isn't a guard.

### Amended: a change of a setting

An agent's change of a setting waits for a click on the board ([0061](0061-one-list-of-commands-and-a-yes-on-the-board.md)).
The owner said they don't want to click for what they just told the agent to do. So the same switch covers it (2026-12-31):

- **The agent passes the yes on with `--said-yes`**, for the command the owner said yes to. Where the switch is off, the command
  waits on the board as it would have, and the agent is told so.
- **Only for changes of settings**: `settings set`, `models set`, `sail set`, `projects set`, `projects order` and
  `projects checks set`. Each says so in the list of commands (`spokenYes`), and a test holds the list to these. No other command
  that waits takes it, resuming Sail and rejecting a suggestion included.
- **Never for what always waits for a yes on the board**, by what is changed and not only by the command: a setting that runs a
  program, starts agents, loses tasks or takes a device that can manage Cortex (`settingRights.ts`); switching on
  one of the owner's own automations; skills, automations and anything deleted for good. A setting nobody gave a right is among them.
- **The switch itself is no setting of the board**, so no command changes it. It stays with the owner, in a signed-in browser that
  can manage Cortex. If it ever gets a command, that one always waits for the click.
- **There is no version to tie the yes to.** Instead the change is made from the value there was when it was asked, and the
  notification says what it was before and what it is now, so it can be changed back. It names the `history <id>` that has both in full
  first, as a long value is cut there and the bell shows only its start. It comes once for each change, no switch turns it off, and no agent can mark it
  read. `history` says who passed the yes on.

## What this can't prove

- **That the owner said yes.** Cortex has the agent's word, and an agent can be misled by what it reads.
- **That the owner was there.** A T3 Code thread or a terminal session that Sail started looks the same to Cortex as the owner's own
  chat on that machine, so with the switch on, both can use the tool. The switch's hint says so. The owner chose this over
  allowing it only on machines that take no new work.
- **That the mark on a run is honest.** An agent with a shell can call the machine's endpoint without it. A command has no such
  mark at all: a run of Sail's with a shell can type `--said-yes` where the switch is on.

So the switch is a decision about everything that runs on that machine. What limits the harm: it is off until switched on, the
version ties each yes to a text, and the notification tells the owner at once, with how to stop each task where it is
by then (`howToStop`). Turning Sail off keeps one from starting. One that has started also goes back to Backlog: its pull request is
otherwise still reviewed, fixed and merged, whatever its Sail flag says. Its thread or session is stopped apart.

## Consequences

- With auto-merge on, a task approved this way may reach its target branch with no step of the owner's, as any approved task may.
  The agent has to say which ones before it asks.
- `approve_task` only approves. The agent plans, moves and flags with the tools it has, and approves last, as a change
  to the text, plan, project, branch or machine afterwards cancels the approval. The exception is a Trusted machine's task in
  Backlog: its move is refused until the go, so the agent finishes its text and plan, approves it, then moves it.
- Auto-merge turned on after the yes doesn't cancel it, as with every other approval: an agent may do that only when the user told it to.
  `approve_task` says so. Turned on before the yes is recorded, it is part of the version.
- Where the switch is off, an agent is told to point the owner to **Start these tasks?** (0053).
- A runner from before this lists no such tool, whatever the switch says, and its agents are told the same.
- A new way for an agent to act on the owner's word asks for this switch, or for one of its own; it doesn't go by trust.

## Alternatives considered

| Option                                                         | Why not chosen                                                                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Keep 0053's window as the only way                             | The owner said yes already, in the chat where they read the plans                                                  |
| Only on machines that take no new work                         | It keeps Sail's threads from using it, but the owner's main computer takes work, and is where they chat            |
| Make it a level of trust                                       | Trust is about what a machine's agents create by themselves; this is about what the owner says, for any task       |
| Have the agent quote the owner's words, kept with the approval | It looks like proof and is still the agent's word                                                                  |
| A code the owner reads from the board into the chat            | Proof, but a step on the board again, which this is meant to remove                                                |
| Cancel what was passed on when the switch goes off             | The owner's yes doesn't stop being theirs; a task they don't want is taken back like any other                     |
