# 0053 One yes on the board starts all the tasks an agent flagged

Status: Accepted (#543). Amended by [0056](0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md): on a machine the owner
switched it on for, an agent may pass on the yes after all.

Adds to [0046](0046-machine-trust-is-a-property-of-its-credential.md), which has "Still no Approve button": this is one
button that approves several tasks. How a task is approved, by whom and for which version stays as it was.

## Context

The owner tells an agent in chat which tasks Sail may start, and the agent flags them. Its flag approves nothing (0046),
so each task still waited: the owner had to open every one and turn Sail off and on again. The bulk menu's **Turn Sail
on** passed them over, as they were flagged already. With 19 tasks that is 19 panels for a decision already made.

An agent can't be let give the yes. It also reads email, web pages and issues, so "the user agreed" is only its word.

## Decision

- **An agent's flag is the request.** There is no tool for it and nothing is stored. The list is every task in Planned with
  Sail on that needs approval (`waitsToStart`), one that changed after an earlier yes included.
- **The owner says yes on the board**, in one window, "Start these tasks?". It names each task, where it came from, where
  it runs and whether Sail may merge it, and a title opens the task.
- **Each yes carries the version its row showed**, through the same request as turning Sail on for one task. A task that
  changes while the window is open is marked, loses its tick and needs a look and a tick of its own; **Select all** leaves it
  out. The server refuses a yes for another version, and the window goes by its answers when it says how many were approved.
- **No new way for anyone else to approve.** The connector still has `approve_task`, one task at a time.
- **The owner is told once per batch**, not per task: 30 seconds after the last flag, and again only for a task that was flagged or
  changed since.

## Consequences

- One click can approve tasks the owner didn't open. The window shows what each is, and the owner named them in the chat; reading
  them is their choice, as when they turn Sail on from the bulk menu.
- An agent can put a task in the list that nobody asked for. It starts nothing: the row says where it came from, and the
  owner unticks it or turns Sail off with **Don't start these**.
- Sail's own hint that flags several tasks at once still approves none (0046): it names no task.
- What a row says beyond the version (whether Sail may merge) is watched by the window alone, as the server's version doesn't cover it.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| A tool, or an argument, with which the agent passes on the yes | Anything the agent read could have told it to; its word is no proof |
| A stored request with its own table and tool | The flag already says the same, and couldn't get out of step with itself |
| An Approve button on each task | Still one click per task, and 0046 turned it down |
| Trusting the machine instead | It lets every later task through, for a yes that was about these |
