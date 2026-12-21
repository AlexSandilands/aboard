# 0041 Cortex is the only server, and every computer, its own included, is a runner of it

Status: Accepted. Built (#E8, #394-#399, #401, #405, #410); working offline (#400) is later work. Corrected by
[0046](0046-machine-trust-is-a-property-of-its-credential.md): a call this computer's runner passes on was a machine's,
not the owner's; with `local` sign-in it is the owner's now, and every other machine has the trust the owner gives it.
Amended by #421 for Tailscale: the rule under "What each provider may face" that the login is believed from loopback
with serve's forwarding headers no longer holds. With `tailscale` sign-in the server also listens on a Unix socket,
`<data dir>/serve/tailscale.sock` (0600 in a 0700 folder), and `tailscale serve` points at it. The login header is
believed on that socket alone, where the guard checks `X-Forwarded-Host` against the server's hosts instead of `Host`;
over TCP it names nobody. Tailscale sign-in is refused on Windows, which has no such socket to restrict. Recorded by #425:
Windows has no background service for Cortex (#397): there, this computer's Cortex runs in the desktop app or as
`<id>-server --cortex`. Amended by [0049](0049-a-local-cortex-uses-this-computers-gh.md): this computer's Cortex uses its
`gh` until a GitHub App is connected, and a folder that is a checkout with an `origin` is keyed by its repository.

Supersedes "Local boards stay" in [0025](0025-cortex-cloud-server.md#one-server-one-protocol), and with it the local
board's guard of [0003](0003-localhost-guard.md) for the server: 0003 stays the guard of a runner. Retires
[0017](0017-board-hosts-a-runner.md) and the held tasks of [0016](0016-held-tasks-single-writer.md), both gone since
#401. Builds on [0026](0026-cortex-sign-in-and-devices.md) (devices),
[0027](0027-runners-connect-outward.md) (runners connect outward) and [0031](0031-a-machine-joins-with-a-short-code.md)
(joining with a code).

## Context

There are five ways a board and a machine come together, each with rules of its own: a board on this computer (the
`board` role, loopback only, 0003), a runner that a board installs over SSH and dials (0015), a runner that connects
outward with a join code (0027, 0031), a board that hosts a runner in its own process with calls handed between them
(0017), and Cortex, a board in the cloud (0025). 0025 kept local boards and made Cortex optional.

In use the split hurts. When the board lives on one computer and that computer is off, agents on the others refuse
whatever their machine doesn't hold (0016's single writer), so a task gets filed on a runner under a machine's number
because the board can't be reached. Two ways to connect a machine, plus the hosted runner, mean more code paths, more
docs and more ways to get it wrong. And 0025's own principles already point the other way: every client talks to a
server over one protocol, and each board lives on exactly one server.

## Decision

### One server, and every computer is a runner of it

- **Cortex is the only way to run the board.** "Running locally" means a Cortex runs on this computer. Where it runs is
  the user's choice: this computer, an always-on machine at home, or the cloud (the image, [hosting](../guide/hosting.md)).
- **Every computer is a runner of that one Cortex**, the one Cortex runs on included. A runner connects outward with a
  join code (0027, 0031), which is the only way a machine connects.
- **This computer's runner starts inside Cortex's process**, as a second server in the runner role with its data dir
  and database apart, as 0017 kept them apart. Its home is the runner's own (`~/.<id>-runner`, not a folder of
  Cortex's), so it survives Cortex moving to another machine. Cortex joins it to itself over loopback by minting a join
  code in-process; the runner keeps the credential it gets, as `<id>-server connect` keeps one.
- **It is on by default for a Cortex with `local` sign-in** and off otherwise, and either way the environment can switch
  it: a cloud host has no agents, folders or logins of the user's. It is a normal runner: the user chooses each
  project's folder on it (0019), and it updates with the app it runs in. While another runner already runs in its home
  (the machine's background service), or its home is connected to another server, Cortex starts none and logs why.
  When the credential it kept no longer works here, Cortex joins it again: nobody can run `connect` for it.
- **What needs a computer keeps needing a runner** (0025's `NEEDS_RUNNER`). Cortex never acts as its own runner: what is
  off in the cortex role stays off at the root, and this computer's runner is how that work happens here.
- **Once a user adds a second machine, the app recommends putting Cortex on an always-on one**: it is the source of
  truth every machine talks to.

### Sign-in is the owner's choice

- **`brandEnv("SIGN_IN")` names the provider**: `local`, `passkey`, `tailscale`, `oidc`, `workos`, or `stand-in`
  (tests and the sandbox). WorkOS is never required. `local` is opt-in: left unset it is `workos`, which doesn't start
  without its variables, as before. The first run on this computer (#397) sets `local`, as the sandbox and the tests do.
- **One provider per server, of three kinds, ending in one place.** A redirect provider (`workos`, `oidc`) sends the
  browser away and trades a code; a header provider (`tailscale`) is told who is there by the proxy before it; the
  ceremony (`passkey`) runs on the server's own page. Each hands the account to the same finish: the owner check, then
  the browser's device or an app's confirm page. So devices (0026), connecting an app (0035), the desktop app (0036) and
  moving a board (0037) don't depend on the provider.
- **The public address has its own variable, `PUBLIC_URL`**, which every provider but `local` needs. WorkOS's redirect
  URL is still read when it isn't set, so a WorkOS Cortex keeps working, and the two have to agree when both are.
- **`local`: a caller on this computer is the owner.** A request from loopback, with no forwarding header and the
  server's own Host (or Vite's, in development), is let in as the owner with no credential, a browser and an agent's MCP alike, as 0003 lets them
  into a local board. A request with a credential is still checked as that device: a runner on this computer, or the
  desktop app, is what it says it is.
- **`local` refuses to start on an exposed address** (`BIND=public`, or behind a proxy), and so does `stand-in`. Neither
  proves who is there.
- **What each provider may face.** `local` and `stand-in` refuse any exposed address. `tailscale` starts only with
  `PROXY=tailscale` and no `BIND`, so `tailscale serve` is the one way in, and the login it names is believed only from
  it: from loopback, with serve's forwarding headers (amended: from serve's Unix socket only; see Status). A `Tailscale-User-*` header anywhere else is refused, like another
  proxy's header. `passkey`, `oidc` and `workos` prove who is there, so they work at any address.
- **Passkeys are the server's own, and a shell on its computer is the way back in.** The first passkey is added with a
  one-time setup link that `<id>-server sign-in setup` prints on the server's computer (in the image, its entrypoint's
  `sign-in setup`): the code is written to `server.sqlite` directly, so no request can make one, and it travels after
  `#`, so no proxy logs it. It works once, for 30 minutes. More passkeys are added signed in; the last one can't be
  revoked. Losing every passkey is mended the same way: whoever has a shell there is the owner, as 0003 has it.
- **With Tailscale, the confirm page's click is the owner's yes** when an app connects (0035). Tailscale can't ask the
  owner to sign in again, as `max_age=0` asks a redirect provider; the confirm page already needs a click of the owner's
  own, after the sign-in.
- **OpenID Connect asks for `max_age=0`, not `prompt=login`**, which Google refuses; the ID token is checked against the
  provider's keys, with its issuer, audience, expiry and the sign-in's nonce, and its email has to be verified.
- **`BIND=private` is allowed for Cortex**, as 0027 allows it for a board: it listens on loopback, private ranges and the
  tailnet. With `local`, callers off this computer need a device credential (a runner's, an agent's), and a browser
  from another computer is refused with a sentence naming the providers that would let it in.

### Cortex is required

- **Runners pass every call through to Cortex and keep no held copies** (#395). With Cortex unreachable the board is
  unavailable, on every computer alike. Working offline is later work (#400), outside this epic.

### Projects without a repository stay

- **A project with no repository is kept**, keyed by the machine and the folder it is in (#396), until its folder has an
  `origin` ([0049](0049-a-local-cortex-uses-this-computers-gh.md)). 0025's "Cortex keys
  projects by the address" holds for a project that has one.

### What goes, and when

- **The board role, the hosted runner (0017), installing and pairing runners over SSH, and held-task replay (0016)
  go** (#401), inside epic #357: the epic doesn't release without it. They stayed until there was a way to bring a
  board over, so nobody's board stopped working first.
- **An existing local board moves into a Cortex keeping all its history** (#399). The first run asks where Cortex runs
  (#397), and Settings can move Cortex to another machine, with a rollback (#398).
- **`pnpm dev` runs this computer's Cortex** (#401): `local` sign-in, Cortex on :4319 with its runner on :4318, and Vite
  on :5317 passing on to Cortex. It stayed on the board role until boards could be brought over, as switching it earlier
  would have opened the user's real setup on an empty Cortex. The sandbox's server is a Cortex with `local` sign-in by default,
  so its `--cortex` is refused.

## Built so far

With this ADR (#E8): `local` sign-in, `BIND=private` for Cortex, this computer's runner inside Cortex joined to it over
loopback, and the sandbox's `--cortex` running both, as its plain server does since #401 ([Cortex](../features/cortex.md#this-computers-runner)).

With #397: the first run asks where the server runs, in the desktop app and as `<id>-server setup`; this computer's
Cortex runs in the app, as the background service's `cortex` part, or as `<id>-server --cortex`
([install](../guide/install.md), [desktop](../features/desktop.md#where-the-server-runs)). With #395: a runner of a
Cortex passes its agents' calls through to it ([0042](0042-runners-pass-every-call-through-to-cortex.md)), though
tasks handed to a machine still go there as copies until #405. With #405: no copies
([0042](0042-runners-pass-every-call-through-to-cortex.md)). With #396: projects without a repository, keyed by machine
and folder. With #398: moving the whole Cortex to another host
([0043](0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md)).

With #401: Cortex is the only server. The board role is gone, with the hosted runner (0017) and its Settings section and
tray item, pairing, machine tokens, SSH installs and terminals, the `ssh` and `direct` routes, the board's polling of a
runner, held copies and their replay on every server (0016), the runner's standby Orchestrate, and moving one board
between a computer and Cortex (0037). `pnpm dev` and `pnpm start` run this computer's Cortex, the sandbox's server is
one, and the desktop app's setups are this computer and elsewhere.

With #394: the `passkey`, `tailscale` and `oidc` providers, `PUBLIC_URL`, the setup link and the passkeys on the
Devices page ([Cortex](../features/cortex.md#sign-in-and-devices)).

With #399: every board of an old board server migrates into a Cortex with its history, from its Settings or
`<id>-server migrate`, and its machines are told to join that Cortex
([Migrating into Cortex](../features/board-moves.md#migrating-into-cortex)). Projects of one repository are combined
then, and machine numbers (`#E7`) become board numbers that the old ones still find.

With #410 ([0045](0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)), that migration is replaced:
Cortex reads the old board server's folder on its computer, or imports a board file written from it, from Cortex's
Settings › Integrations › Boards, keeping the same history; machines join again by hand
([Migrating into Cortex](../features/board-moves.md#migrating-into-cortex)).

## Consequences

- One way to connect a machine and one server to reason about. A machine's card, its credential and its joining are
  the same whether it is the computer Cortex runs on or one across the world.
- A laptop-only user runs Cortex and a runner in one process, as they ran a board before, and sees the same board.
- With Cortex on another machine that is off, there is no board until it is back. That is the trade-off taken for one
  source of truth; it is why the app recommends an always-on machine.
- `local` makes loopback trust part of Cortex's guard, so its checks are 0003's: the Host has to be this computer's
  (`127.0.0.1`, `localhost` or `[::1]` at the server's port, or at Vite's port, `WEB_PORT`, whose proxy passes on the
  page's Host and Origin in development), a browser's Origin has to be too, and no forwarding header may come along.
  Vite's port counts only for callers on this computer. A change to them is a change to both. As on 0003's guard, the
  two paths a machine joins and connects at take any Host and a proxy's headers, so a machine can join through an https
  proxy: there the code or the machine's credential is what gets in, and neither answers a browser.
- Every caller on this computer is the owner, agents included, as on a board: what an agent starts counts as approved
  by the owner (0030's gate holds for other machines' credentials only). What only the owner does at a browser
  (0026's owner-only rules: devices and join codes, boards, what a start is made of, letting the desktop app in or a
  board move) takes a page of this server, as a board's Boards page and shell automations do: a browser sends Origin
  with every write and Sec-Fetch-Site with every request, and an agent sends neither unless it sets out to. So an agent
  talked into it can't make a credential that lets another computer in, with no credential of its own needed.
- Loopback trust can't see a reverse proxy on this computer that adds no forwarding header, such as nginx's plain
  `proxy_pass`: behind one every caller would be the owner. So `local` is never assumed, Cortex warns at every start
  with it, and the image and the hosting guide set `BIND=public` or `PROXY`, which refuse it.
- Code that tells the owner by a browser's cookie has to take the caller the guard let in as the owner as well
  (`deviceOf`), or `local` would lock the owner out of it.
- The passkey pages run a script, the only pages of the server's own that do. It is the server's (`script-src 'self'`,
  no package), so the rule that no one else's code runs where the owner signs in holds.
- A passkey is bound to the public address's host name: moving Cortex to another address means adding passkeys again
  there, with a setup link.
- A Tailscale sign-in is as strong as the tailnet's own login, and a device signed in to the tailnet as the owner is the
  owner. Revoking that device in Tailscale is how the owner shuts it out.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Keep local boards beside Cortex (0025) | Two server models, five ways to connect a machine, and agents refusing work while the board's computer is off |
| Let Cortex act as its own runner | It would undo 0025's "off at the root": the process that faces the network would start agents and shells itself |
| Runner in Cortex's data dir | Moving Cortex to another machine would take this computer's runner and its folders with it |
| Device keys or a pairing code for the owner on this computer | Something to set up before the board opens, for a caller 0003 already trusts on a local board |
| `local` on a public address with a token | A token anyone could copy, and no way to tell the owner from whoever has it |
| Register the first passkey from this computer (loopback) | A passkey is bound to the public host name, and behind a proxy the browser never reaches the server from loopback: it would work only for a Cortex nobody opens from elsewhere |
| `@simplewebauthn/browser` served to the passkey pages | Someone else's code where the owner signs in; the conversion it does is twenty lines |
| `prompt=login` for OpenID Connect | Google refuses it; `max_age=0` asks every provider that honours it |
| Trust `Tailscale-User-Login` behind any proxy | Any client can send it; only `tailscale serve` on this computer replaces it |
| `local` when `SIGN_IN` is unset and Cortex isn't exposed | A reverse proxy on this computer that adds no forwarding header would let everyone in as the owner, where an unset `SIGN_IN` refused to start before; whoever installs Cortex on this computer chooses `local` instead (Alex, 2026-12-16) |
