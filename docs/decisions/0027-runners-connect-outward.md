# 0027 A runner opens the connection to its board, and one service per machine holds it

Status: Accepted, amended by [0031](0031-a-machine-joins-with-a-short-code.md) for joining with a short code and replacing a machine,
and by [0038](0038-a-machine-works-for-every-board-of-one-server.md): one server per runner, and its connection is shared by that server's boards, and by [0042](0042-runners-pass-every-call-through-to-cortex.md): a runner of a Cortex asks it over the connection.
Since #401 the socket is the only route: the `ssh` and `direct` routes, pairing, a runner refusing a paired board's
server, and the hosted runner are gone, and Cortex's long poll on the runner's slim change log goes over the socket
([0038](0038-a-machine-works-for-every-board-of-one-server.md)); a server listening on the user's network
is Cortex's `BIND=private` ([0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)), and the service's parts are a runner and a Cortex. The connection, the runner's
device credential, `connect`, reconnecting and one service per machine hold as written

Supersedes the rule that a runner never calls the board: "the board calls the runner" in
[0015](0015-machine-api-auth.md), kept as an open point by
[0025](0025-cortex-cloud-server.md#what-later-adrs-change), whose design this builds (#343). The rest of 0015 holds
for the routes where the board still does the calling. Amends [0003](0003-localhost-guard.md) and 0015 for a board
that the user opens to their own network, and [0017](0017-board-hosts-a-runner.md) for a machine that runs the service.

## Context

Until now the board dialled each machine, over an SSH tunnel or at an address
([Fleet](../features/fleet.md#routes)). A cloud server has no SSH keys to the user's computers and can't
reach one behind a home router, so there the machine has to open the connection. A board at home gains from the same
thing: a laptop that joins when it wakes needs no address the board can find.

What the two say to each other is settled and tested: the Fleet calls, the change log, held tasks
([0016](0016-held-tasks-single-writer.md)). Who opens the connection doesn't change any of it.

The outline was decided on #334 and #343: one outgoing connection, the same calls, a credential per machine that can
be revoked, one background service per machine, and an opt-in for a board at home to listen on the tailnet or LAN.

## Decision

### The connection

- **The runner opens one WebSocket to `/fleet/connect`, and the board sends its calls back through it.** A call is
  the same method, path, headers and body it would have been over http, in a frame with an id; the answer comes back
  with that id. The runner serves a frame through its own app, so no route exists twice.
- **The connection is a third kind of route** (`socket`), beside `ssh` and `direct`. The link, the sync, held tasks and
  the Fleet card see a route that opened; they don't know who dialled.
- **Calls go one way: from the board to the runner.** The runner answers and never asks. What it has to tell the board is in
  its change log, as before, and the board's long poll on that log crosses the socket as it crosses http.
- **The runner serves `/fleet/*` and the machine's descriptor and update over it, and nothing else.** Not its `/api`,
  `/mcp` or the pairing exchange, so whoever runs a server a machine connects to gets what a paired board gets.
- **The runner reconnects by itself**, with a growing wait, until it is told to disconnect. Both ends send pings to find
  out that a connection is dead. When a machine counts as disconnected, and what follows, is #347's.

### Who is connecting

- **The runner's credential is a device** ([0026](0026-cortex-sign-in-and-devices.md)) of the kind `runner`, made for
  one machine, sent in the `Authorization` header and never in a URL. A board at home issues them too, from its own
  local API. It opens the connection and nothing else.
- **A credential belongs to the first machine that connects with it.** Another machine with the same one is refused,
  and a machine the board knows through another way in isn't taken over by a credential: the user removes it first.
- **Revoking the device closes the connection at once**, and removing the machine from the Fleet revokes its device.
- **The connection stands in for the pairing token** 0015 asks for on each call. The runner opened it, to an address its
  user typed there, with a credential its user gave it.
- **One board per runner still holds**, across both ways in: a runner that is paired with a board refuses to connect
  to another, and the other way round.
- **Connecting starts on the machine**, with `<id>-server connect`, which reads the credential from a prompt or
  standard input and keeps it in a file only the user can read. It goes over https anywhere, and over plain http only to a
  loopback or tailnet address, as 0015 rules for the board's client.

### A board that listens on the user's network

- **`brandEnv("BIND")=private` is allowed on a board**, off by default. It listens as 0015 describes for a runner: every
  interface, dropping whoever isn't on loopback, a private range or the tailnet.
- **Other computers get `/fleet/connect` and nothing else**, with a runner's credential. The board's `/api`, `/mcp`,
  `/events` and pages still answer this computer alone, by the address of the socket and not by a header, so 0003 holds
  for everything a person or an agent uses.

### One service per machine

- **The service is one process that holds the runner and the local server**, each of which can be switched on or off
  while it runs. They are two servers with a data dir each, as 0017 has them, so switching one leaves the other alone.
- **The desktop app uses the service's local server** when there is one, and starts none of its own. A board doesn't
  host a runner of its own while the machine's service runs one: there is never a second.
- **On Linux it is a systemd `--user` service.** macOS and Windows come later.

## Consequences

- A machine behind any router or firewall can join, and a Cortex can run work. The SSH and direct routes stay, and a
  board may have machines of each kind.
- The runner trusts a board it connects to as it trusts one it paired with: that board may start work on the machine. A
  board's address is only as safe as its https certificate or the tailnet.
- Answers cross one connection, so a large one (a session's transcript, a pasted image) can hold up a small one
  for a moment. A message has a size limit.
- A LAN address without Tailscale needs https in front of the board, as a credential would cross the network readable
  otherwise.
- What a proxy in front of a board forwards is refused by 0015's rule on forwarding headers, except on
  `/fleet/connect`, also when the board listens on localhost only. A proxy that adds no such header has to forward that
  path only.
- Something that sends over a connection asks `services.devices.active` first (0026).
- A route added under `/fleet/` on the runner is reachable over the connection without doing anything.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| The runner calls a new API on the board (poll for work, post changes) | A second protocol for the same exchange, with its own replay, refusals and tests, and two to keep in step |
| Server-sent events down, http posts up | Two channels whose order has to be put back together, and a proxy may hold back a stream |
| Long polls from the runner, each carrying the board's next call | Works through any proxy, but every call waits for a poll to be open, and a dropped one is hard to tell from a slow one |
| A tunnel (Tailscale, cloudflared, reverse SSH) from the machine | Another program, account and login on both ends, which a cloud host may not allow |
| Pair the runner with a one-time code over the socket | A second credential beside the device, with its own list and its own revoking |
| A runner connected to several boards | 0015's one board per runner is about who may start work there, and that hasn't changed |
| One server playing both roles in the service | 0017: another board's tasks must never reach this board's tables |
