# 0049 A Cortex on this computer reaches GitHub with its `gh` until an app is connected, and keys a folder by its repository

Status: Accepted. Decided with the owner on 2026-12-22 (Alex).

Reverses "No `gh` at home" in the status of [0034](0034-cortex-reaches-github-through-its-own-app.md), and brings back
[0006](0006-github-graphql-via-gh-token.md) for a Cortex on the user's own computer. Changes
[0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md#projects-without-a-repository-stay)'s folder
projects: one whose folder is a checkout with an `origin` is keyed by the repository.

## Context

0034 gave Cortex a GitHub App because a server in the cloud has no `gh` and nobody to sign it in. 0041 made every server a
Cortex, and the app came with it: on the user's own computer, where `gh` is signed in, nothing read or merged a pull
request until the owner had made a private app, installed it on each repository and kept the cookie secret that seals its
key. Before 0041 it worked at once.

Two faults made it worse: GitHub refuses the manifest of a server on a loopback address, because it checks the webhook's
address even with webhooks off, and the desktop app dropped the form that carries the manifest.

A folder added as a project had the same kind of gap. Its `origin` wasn't read, so it became a project with no
repository. The app only opens the board's projects' repositories, so its pull requests couldn't be read at all.

## Decision

### Which login GitHub is reached with

- **A Cortex with `local` sign-in and this computer's runner switched on uses `gh` while no app is connected.** Both are
  needed (`config.signIn.provider`, `config.localRunner`): together they say that the server runs on the user's computer,
  as the user, for them alone. Every other Cortex needs the app, and never runs `gh`.
- **A connected app wins.** The login is chosen for each call, so connecting or disconnecting takes effect at once, on
  every board. An app whose key can't be read (a new cookie secret) isn't connected: `gh` is used, and Settings still says
  to connect again.
- **Everything about the login follows the one in use**: the token, the status, which hosts are reached, whether it may
  merge (`viewerPermission` for `gh`, what the app was granted for the app), whose comments are the board's own, and
  what an error tells the user to do. Tokens and rate limits seen with one login are dropped when it changes, and when
  `gh` is seen signed in as another account, on every board at once. That account is the one `gh` has active, even while
  it is rate-limited or expired and another still works: its token is the one `gh` gives out.
- **Cortex runs `gh` itself, for the sign-in checks and `gh auth token` only.** It is this computer's `gh`, the one the
  runner in the same process uses. No machine operation returns a token, so a machine elsewhere can't be asked for one,
  and the token is never stored, logged or sent to the browser (0006).
- **With `gh`, the board reaches any repository and host `gh` can open**, as before 0041. The app stays limited to the
  board's projects' repositories (0034).
- **A merge shows as whoever's login made it**: the user with `gh`, `<slug>[bot]` with the app. One merge per task at a
  time (0034) holds for both.
- **A disconnected app's comments stay the board's own.** Disconnecting remembers the bot's login (not a secret), so
  Sail doesn't answer its own old reviews as somebody else's.

### Connecting an app from anywhere

- **The manifest names no webhook**, for any address: webhooks were always off.
- **Connecting is a page of the server's**, `/api/github-app/connect`, with one button that posts the manifest to GitHub and
  no script. The desktop app opens that page in the user's browser, so the form is posted there and nothing is lost on
  the way.

### A folder with an `origin` is keyed by its repository

- **Adding a folder** that is the top of a main checkout whose `origin` names a repository, on any host, makes the
  repository's project, with the folder as that machine's checkout. A subfolder, a linked worktree and a folder with no
  such `origin` stay folder projects (0041).
- **A repository the board already has** opens that project, brought back when it is archived, and sets the folder as its
  checkout on the machine if it has none there.
- **An existing folder project is keyed by the `origin` its folder gains, without asking the owner.** Its folder stays as
  the machine's checkout, and **Runs on** stays as it was. It waits while a task or a Sail run works in the folder. It
  isn't done when another project has the repository, on this board or another of the server: two projects can't be merged
  unasked, so the notice stays for the owner.
- **An `origin` whose host may be an SSH alias** (`git@github-work:acme/app`) keys neither: no other machine could clone
  from that address, nor would a pull request match it. The folder's settings offer it to the owner. An agent's call that
  names such an address goes to that address's project, as before.

## Consequences

- A local board reads and merges pull requests with nothing to set up when `gh` is signed in. Without `gh`, or signed
  out, Settings says which it is and how to fix it, or to connect an app.
- Every GitHub call may go out under either login. Code that depends on whose it is asks at the time of the call, never
  when the server starts (`githubLogins.ts`).
- With `gh` a merge has the user's own rights, workflow files included, and a branch rule that needs a person is met.
- Any agent on this computer can already use `gh`, so the server using it opens nothing new there. A server moved to
  the cloud ([0043](0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md)) loses it, and needs the app.
- A project's key can change without the owner. Its id, tasks and numbers don't, so links and agents that name it by
  id, number or folder still find it.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Keep the app as the only way, and only fix connecting it | Several steps and a second identity for something `gh` already does on that computer |
| `gh` only, and no app at home | The owner may want merges to show as a bot, or a token limited to the chosen repositories |
| Ask this computer's runner for the token | An operation that hands out a token could be asked of any machine; the runner is the same process and user anyway |
| `gh` on any Cortex that finds one | A server others can reach would hold a login that opens everything its user can |
| Choose the login at start | Connecting or disconnecting would need a restart |
| Ask before keying a folder project | The badge asked, and nobody saw why their pull requests weren't read |
| Leave the webhook out only for loopback | Two manifests to keep right, for a webhook that is never on |
