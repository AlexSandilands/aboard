# 0034 A cloud server reaches GitHub through a GitHub App of its own, and merges what nobody else is merging

Status: Accepted. The app, its secrets and the one merge per task hold. Amended in three places by what was built
later, recorded by #425 and [0049](0049-a-local-cortex-uses-this-computers-gh.md):
- **`gh` at home, until an app is connected.** Every server is a Cortex since
  [0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md), and for a while the one on this computer
  needed the app too. Since [0049](0049-a-local-cortex-uses-this-computers-gh.md) it uses this computer's `gh` while no
  app is connected, and merges then show as the user. A Cortex anywhere else needs the app.
- **No merges by a machine's Sail.** A machine keeps no copy and runs no Sail of its own
  ([0042](0042-runners-pass-every-call-through-to-cortex.md), [0044](0044-cortex-decides-every-run-of-work-without-a-task.md)):
  Cortex's Sail, the Merge button and `merge_task_pr` merge every task, through the app.
- **No wait after a forced take-back** (decided on #405). A machine holds no copy to give up, so the task goes on at
  once; the machine is still told to stop and push, and until it has answered only a new Any machine pick keeps off it.
  The section "After a forced take-back" below no longer holds.

Amends [0006](0006-github-graphql-via-gh-token.md) for the cortex role (the token isn't `gh`'s there), builds on
[0016](0016-held-tasks-single-writer.md), [0028](0028-a-lost-machines-tasks-are-reassigned-by-hand.md) and
[0033](0033-a-server-holds-several-boards.md).

## Context

A board reads and merges pull requests with the token `gh` holds (0006). A cloud server has no `gh` and nobody to sign it
in, so on Cortex pull requests weren't read at all and nothing could be merged from a phone. A personal token pasted into
it would open every repository its owner can reach, for as long as it lives, and show every merge as the owner.

Once the server can merge, it can also merge at the same time as something else: the owner's Merge button, an agent's
`merge_task_pr`, the server's Sail and a machine's Sail, which holds the task (0016). GitHub merges a head once and
refuses one that moved (`expectedHeadOid`), which keeps the code safe, but not the board: two merges race to a refusal
that reads like a failure, and a task handed to a machine mid-merge has two writers.

The outline was decided with the owner on #345 (2026-12-14).

## Decision

### The connection

- **A GitHub App, made by the one-click manifest flow.** The owner presses Connect GitHub; the server sends a manifest
  with the permissions the board uses and nothing else (pull requests, contents, checks, commit statuses, actions and
  issues), GitHub makes a private app on the owner's account and sends the browser back with a one-hour code, which the
  server trades for the app's id, slug and private key. The owner then installs it on the repositories they choose. No
  webhooks: the board polls as before.
- **The return needs the state the server sent the browser out with**, once, within ten minutes, from the signed-in
  owner. A forged, reused or late state is refused, and so is a code GitHub won't trade.
- **One connection per server, not per board.** It is in `server.sqlite`'s `secrets` table, sealed with the cookie secret
  as #388's secrets are (`services/access/secrets.ts`), so it outlives a board, a new board has it at once, and connecting or
  disconnecting applies to every board. A restore from the bucket brings it back; a new cookie secret makes it unreadable,
  and the owner connects again.
- **The private key never leaves the server**: no API answer, log, dump or the browser has it. What the web app sees is
  the app's name, its owner, the repositories it is installed on and whether it works.
- **A board only reaches its own projects' repositories.** Each installation token is asked for one repository at a time
  (`repositories: [name]`), and only for a repository one of the board's projects names. Two boards share the app, and
  neither can read a repository that only the other tracks.
- **Tokens are kept in memory** and asked for again five minutes before their hour ends, or when GitHub refuses one. An
  installation removed on GitHub makes the repository say "not installed", with the way to install it.
- **Boards on a computer keep using `gh`**, unchanged (now only while no app is connected: see Status). The role decides; nothing mixes the two.

### Who merges

- **A merge that starts on the server goes through the app and shows as the app**: the web Merge button,
  `merge_task_pr` and the server's Sail. It sends nothing to a machine. Whether the server may merge is judged from the
  permissions the app was granted on that repository, not from the account of whoever polled last.
- **A task a machine holds is merged by that machine's Sail with the machine's own login** (no longer holds: see Status), as before, and the server's
  Sail never touches it.
- **The Merge button merges a held task too**, after a warning when an agent or a Sail run is at work on it. The machine
  sees the merge at its next look and finishes the task.
- **`merge_task_pr` refuses a busy task** (an agent or a Sail run at work on it, or a hand-over going) and says what is
  busy. Otherwise it merges a held task too, under the same auto-merge flag and checks as before.
- **One merge per task at a time.** The three server paths take a claim on the task first and refuse a second while one
  is going. A hand-over is refused while a merge is claimed, when it starts and again when it is confirmed. A machine
  refuses to give up a task it is merging, as it refuses one it finished. The claim is in memory: after a restart the next
  poll shows whether the merge landed, and `expectedHeadOid` still keeps GitHub from merging twice.
- **A pull request found merged is done**, whoever merged it: the server moves the task to Done, and a machine finishes its
  own copy.

### After a forced take-back

No longer holds: see Status.

- **The server's Sail keeps off a task a machine lost until that machine has let go**: it reconnects and gives its copy
  up, its log shows it no longer has the task, or the owner removes it. There is no timeout, since silence doesn't say
  whether its agent stopped. The five-minute disconnect doesn't end it.
- **It is never silent**: the task says "Waiting for <machine> to let go", is flagged once the wait is all that stops a
  merge, and offers Merge now and Remove machine.
- **A pull request nobody holds that gets stuck** (a conflict, failing checks) is flagged with an offer to hand the task
  to a machine. The server never does that by itself: it can merge, but not fix.

## Consequences

- Every GitHub call names the repository it is about, since the token depends on it. A call that can't is a bug the
  app's token manager refuses.
- Merges from the server show as the app on GitHub, not as the owner. A branch rule that only lets people merge needs the
  app added to it.
- Whether merging a pull request that changes a workflow file needs the Workflows permission as well, and whether
  `viewerPermission` is filled in for an app, aren't settled by GitHub's docs. The board doesn't depend on the second,
  and the first is checked by hand on the hosted Cortex. Until then the app doesn't ask for it, since it would let the
  server's key change CI itself, and a merge GitHub refuses for it says so in plain words.
- The app's key opens the chosen repositories with write access. Anyone with the cookie secret and a copy of the database
  has it, which is already true of the backup's deploy key.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| A personal access token pasted into Settings | Opens everything its owner can reach, shows every merge as them, and has to be renewed by hand |
| OAuth sign-in to GitHub as the owner | A user token, with the same reach, and a second sign-in to keep |
| `gh` in the image, signed in by the owner | A login on a public server that opens every repository, and nobody to sign it in again |
| One app connection per board | A new board would need connecting again, and deleting one would cut off a repository another board uses |
| Asking a machine to merge a held task | The owner is merging from a phone because the machine is off |
| A claim in the database | It would outlive a crash with nothing to clear it; GitHub's head check already covers a restart |
| Handing a stuck task to a machine by itself | The machine may be busy or the wrong one, and a merge conflict is the owner's call |
