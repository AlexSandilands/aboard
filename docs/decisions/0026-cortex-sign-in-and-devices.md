# 0026 A cloud server has one owner, who signs in with WorkOS, and a credential of its own for each device

Status: Accepted, amended by [0031](0031-a-machine-joins-with-a-short-code.md) for the path a machine joins at,
by [0033](0033-a-server-holds-several-boards.md) for where devices are kept, by
[0035](0035-any-mcp-app-connects-after-the-owners-sign-in.md) for a `connector` an app gets by signing in, whose access
renews, by [0051](0051-one-permission-says-which-devices-manage-cortex.md) for which of the owner's devices manage Cortex,
and by [0061](0061-one-list-of-commands-and-a-yes-on-the-board.md) for the `cli` credential of a computer's terminal

Builds what [0025](0025-cortex-cloud-server.md) decided about people and credentials (#341). Amends
[0003](0003-localhost-guard.md) for the cortex role only; a board and a runner keep it, and
[0015](0015-machine-api-auth.md), as they are.

## Context

[0003](0003-localhost-guard.md) trusts every caller on the server's own computer, and nothing else can call. Cortex is
opened from a phone and written to by agents and runners elsewhere, at a public address behind a host's proxy. There a
local peer, a `Host` header or a missing `Origin` proves nothing, anyone can send the headers a proxy adds, and whoever
gets in holds the whole board. Agents use the board too, and an agent can be talked into things by what it reads.

## Decision

- **Cortex has a guard of its own** (`apps/server/src/http/publicGuard.ts`), not a setting of the localhost one. Every
  path is closed unless it is on a short list of whole paths: the health check and the sign-in pages. A server in this
  role doesn't start without sign-in set up.
- **The sign-in service only says who is at the browser.** It sits behind `SignInProvider`
  (`apps/server/src/integrations/signIn/`). WorkOS AuthKit is the real one, called over its REST API with a state and
  PKCE. From then on everything uses credentials this server issued, so they work, and can be revoked, without WorkOS.
- **The owner is named in the configuration**, by email address (`brandEnv("OWNER_EMAIL")`), and only that address, verified
  by the service, gets in. Not whoever signs in first: the address is public before its owner gets to it.
- **One credential per device**, of three kinds, on the pairing tokens' pattern: 256 random bits, shown once, stored as
  a hash, revoked by deleting the row.
  - `browser`: made by signing in, held in a signed `__Host-` cookie (HttpOnly, Secure, SameSite=Lax), good for 90 days.
  - `client`: an app or an agent. Sent as `Authorization: Bearer`, never in a URL. Opens the board.
  - `runner`: a machine. Opens the machine API (`/fleet/*`) only.
- **Only a signed-in browser manages devices.** Every credential a program holds is refused there, Claude's connector's
  (#348) included, and no MCP tool does it.
- **Proxy headers are believed from one named proxy** (`brandEnv("PROXY")=railway`), and then have to be what it sets. With none
  named, a request that carries any is refused. `brandEnv("BIND")=public` needs one named, since the server itself speaks
  plain http.
- **The stand-in provider lets anyone in**, so the configuration refuses it together with `BIND=public` or `PROXY`.

## Consequences

- A route added later is closed without doing anything. One that must be open has to be added to the guard's list, and
  a test that asks every route without a credential fails until it is named there too.
- `brandEnv("TOKEN")`, one token for everything, is refused in this role.
- Something that outlives a request (a stream, a runner's connection) has to ask `services.devices.active` again
  before it sends. Revoking only stops the next check.
- The server's calls to its own app carry no credential. They pass as `asInternal` requests.
- Whoever reads the owner's mail can become the owner, as the code sent by email is the way back in. That is the cost
  of a recovery that needs no one else.
- Changing the cookie secret or the owner's address signs every browser out. It leaves clients and runners alone, so
  a new owner has to revoke the last one's.
- Another host or a proxy of one's own needs an entry in `http/proxy.ts` that says what that proxy sets.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| WorkOS's session (access and refresh tokens) as the board's | Every device would depend on WorkOS being up, a runner can't sign in, and revoking one device would be a call to them |
| The first account to sign in becomes the owner | Whoever finds the address first has the board |
| WorkOS's SDK | Two requests don't need a dependency, and the server bundle stays small |
| Believe `X-Forwarded-For` | A client can send the start of the list |
| Let a `client` credential manage devices | An agent that reads a malicious issue could add a device for its author |
