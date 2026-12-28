# 0046 A machine's trust belongs to its credential, and the owner approves by flagging or planning a task

Status: Accepted. Amended by #421 and recorded by #425:
- **`self` is known by its credential too**, not by its instance id alone, which is no secret: the runner whose
  instance id is `ownRunner()` and whose credential is the one this Cortex's own `localRunner.join` made in its process
  (`ownRunnerDevice()`). A code can't join as that runner.
- **With `local` sign-in every caller on this computer that brings no credential is the owner** (#E8's decision, kept):
  a request from there that carries the version of the task it showed (`approving`) approves by flag or move, as the
  owner's browser does. The MCP tools `update_task` and `move_task` send no such version, so an agent's flag or move
  approves nothing on any sign-in; the owner's own browser is what approves this way.

[0053](0053-one-yes-starts-the-tasks-an-agent-flagged.md) adds one window where the owner says yes to every flagged task that waits.
[0056](0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md) lets a yes passed on by the connector, or by an agent on a machine the owner
allowed it for, give a Trusted machine's task its go.

Amends [0030](0030-the-owner-approves-what-others-add.md): its rejected "approve a source once" now holds for a machine the owner
picks, and turning Sail on or moving a task to Planned approves it as a start does. Corrects
[0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md), which said every caller on this computer is
the owner: a call passed on by this computer's runner was a machine's until now.

## Context

Since #401 every computer is a runner of Cortex, this computer's own included, and agents register the runner
(`http://127.0.0.1:<runner port>/mcp`) rather than Cortex. The runner passes every call on to Cortex with its machine's
credential ([0042](0042-runners-pass-every-call-through-to-cortex.md)), so the call is the machine's, and 0030 made a
machine's task wait for the owner. On a Cortex with `local` sign-in that turned every task an agent on the owner's own
computer created through the runner into one that waits, although the same agent calling Cortex directly is the owner.

Waiting tasks were also hard to let through. Only a start approved one, so a task the owner flagged for Sail, or moved
to Planned to say "do this", stayed waiting and Sail skipped it ("it needs approval"). An owner with a machine they use
like their own had to start every one of its agents' tasks by hand.

0030 turned down approving a source once, because an agent also reads email, web pages and issues. That still holds for
an agent. A machine is different in one way that matters: the owner put it there, its credential is theirs to revoke,
and they know what runs on it.

## Decision

- **Each machine has a trust level, stored on its device credential**, never on its name: Ask (the default), Trusted or
  Full trust. Joining again makes a new credential, which starts at Ask; revoking the credential takes the trust with
  it. Only the owner sets it, in a signed-in browser (`PUT /api/fleet/:id/trust`, under `OWNERS_WRITES`), and every
  change is logged.
- **Ask** is 0030: its agents' tasks wait for the owner.
- **Trusted**: its agents' tasks are approved as they are made (`how: "trusted"`, with the machine, the credential and
  the level), but land in Backlog, and only the owner moves one to Planned: no agent can, the machine's own or
  another's, and neither can the owner's connector, which sends the user to the board for it. The owner moving it
  there, on the board, is the "go" (so is the owner starting it, or turning Sail on for one an agent has taken past
  Planned itself; amended by board task #20, as Sail merges nothing without it either): until then the approval counts for nothing that
  starts work (`awaitsGo`), whatever the task's status, so an agent moving it on to In progress or Review with a PR
  doesn't let Sail's PR automations or a thread start on it either.
- **Full trust**: its agents' tasks are approved and land where they would. Sail starts one only once it is flagged, and
  nothing turns the flag on for them: an agent sets it only when it was told to.
- **A trust approval lasts while the trust does.** An edit by the machine whose trust approved the task keeps it; anyone
  else's follows 0030. Lowering the level or revoking the credential cancels the trust approvals of that machine's tasks
  that haven't started. Raising it approves nothing already waiting.
- **This computer's runner is the owner** on a Cortex with `local` sign-in: a call it passes on counts as the owner's
  (`self`), as the same agent calling Cortex directly would. It is known by its instance id (`ownRunner()`) and its
  credential (amended: see Status), never by its name, and its trust can't be set. With any other sign-in it is a machine like the rest.
- **The owner approves by turning Sail on for a task or moving it to Planned**, as well as by starting it. The board
  sends the version of the task it showed with the flag or the move (`approving`), which is approved as it was then.
  The flag or the move happens either way; a task that changed since keeps waiting, and says so. Only the owner's own
  browser approves this way (amended for `local` sign-in: see Status): an agent's flag or move doesn't, and the connector still has `approve_task`.
- **Still no Approve button.** Each way to approve is something the owner already does to say "do this".
- **The runner introduces itself as `cortex`**, the name agents register it under, as Cortex's own `/mcp` does.

## Consequences

- An agent on the owner's computer works as the owner again through the runner, with the runner's folder, self-link and
  image support that Cortex's own `/mcp` refuses.
- A trusted machine's agents can fill Backlog with approved tasks, but nothing starts until the owner plans one (Trusted)
  or someone they told flags one (Full trust). Full trust is for a machine whose agents read nothing the owner wouldn't
  act on.
- Every check before a start reads the one `isUnapproved`, so the new ways to approve need nothing at each start site.
  A new way to approve is a new `how` and goes through `approvals`, with the version the owner saw.
- The trust is the credential's, so anything that makes a machine a new credential (joining again, a replaced install)
  starts it at Ask, and a revoked credential can't leave approvals behind.
- Sail's hint that flags several tasks at once approves none of them: the owner didn't look at each.

## Alternatives considered

| Option                                                  | Why not chosen                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Trust by machine name                                   | A name can be changed or reused; the credential is what the board can check                         |
| An Approve button                                       | One more click for what flagging or planning a task already says                                    |
| Let any flag approve, an agent's included               | Agents set the flag, and 0030's point was that it says nothing about what the task said at the time |
| Treat every runner on the owner's computer as the owner | A second runner there may be a different user's, and the board can't tell it from another computer  |
| A level that creates tasks for Sail by itself           | Agents don't create tasks for Sail on their own; left as an idea                                    |
