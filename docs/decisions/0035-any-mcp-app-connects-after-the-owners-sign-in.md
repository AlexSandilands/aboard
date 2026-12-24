# 0035 Any MCP app may connect to a cloud server once the owner signs in and allows it, as one connector device

Status: Accepted. Amended where it says WorkOS: the owner now signs in with whichever way the server is set to
(`SIGN_IN`: passkeys, Tailscale, any OpenID Connect provider or WorkOS, chosen in
[0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)), and an app's confirm page follows that
sign-in whichever it is. Every server is a Cortex, so "a board on a computer is unchanged" no longer applies: with
`local` sign-in an app on this computer is the owner and needs no sign-in. Amended by
[0051](0051-one-permission-says-which-devices-manage-cortex.md): the browser that allows an app must be signed in to Cortex itself
and able to manage it.

Amends [0025](0025-cortex-cloud-server.md), which had WorkOS sign Claude's connector in, and
[0026](0026-cortex-sign-in-and-devices.md), whose credentials were all handed over once, by the owner, and never
renewed. A board on a computer is unchanged: it has no sign-in.

## Context

The owner wants to reach a cloud board from the assistant they talk to: Claude, ChatGPT, Antigravity, whichever speaks
remote MCP. Those apps add a server by its address and sign in with OAuth: they find the server's metadata from a 401,
register themselves, send the user's browser to an authorization page and trade what comes back for tokens. They can't
be handed a bearer token the way a coding agent's config file can, and the [Devices page](../features/cortex.md#devices)
only hands out tokens.

0025 had WorkOS sign the connector in. WorkOS would then issue the app's tokens, and every app would depend on WorkOS
being up and on the WorkOS dashboard knowing the app. 0026 had already turned that down for browsers: WorkOS only says
who is at the browser, and the server's own credentials do the rest.

Each app does it a little differently, and none is known in advance:

| App | Registers by | Sends the user back to | Beyond the MCP specification |
| --- | ------------ | ---------------------- | ---------------------------- |
| Claude | A client metadata document, else automatic registration | `https://claude.ai/api/mcp/auth_callback` | `resource` equal to the address the user typed; `invalid_grant` once revoked ([Claude](https://claude.com/docs/connectors/building/authentication.md)) |
| ChatGPT | A client metadata document (`https://chatgpt.com/oauth/client.json`), else automatic registration | `https://chatgpt.com/connector_platform_oauth_redirect`, or `…/connector/oauth/{id}` | `iss` on every answer of the authorization page, success and error, when the metadata says so; `resource` on both requests; asks for every scope in `scopes_supported` ([OpenAI](https://developers.openai.com/apps-sdk/build/auth)) |
| Antigravity | A client metadata document on a computer, automatic registration for its remote agents (`client_name` "Google Antigravity Remote") | `https://antigravity.google/oauth-callback`, `https://antigravity.google.com/oauth/callback` | Reads `/.well-known/openid-configuration` too; a static `headers` token works as well ([Antigravity](https://antigravity.google/docs/mcp)) |

None of the three sends the user back to a loopback port, though desktop MCP clients do.

## Decision

### The server issues the app's access itself

- **The server is its own authorization server** for its `/mcp`, with the
  [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) profile: protected
  resource metadata (RFC 9728), authorization server metadata (RFC 8414), the authorization code flow with PKCE S256
  only, and refresh tokens that rotate. The issuer is the server's configured public address, never a request's `Host`.
- **The owner signs in with WorkOS every time**, with the passkey, as a browser does. WorkOS still only says who is at
  the browser. Signing in here makes no `browser` device: the app's browser window may be one the owner never uses again.
- **Then a confirm page, every time**: the app's name, marked as given by the app and not checked, where it sends the
  owner back, that it can approve tasks, start work and merge on every board of this server (or, connecting to one
  board's address, on that board), and that a coding agent should get a credential from the Devices page instead. Allow or Cancel.
- **One connection is one `connector` device**, made when the app trades its code for tokens, so a connection that was
  allowed and never finished leaves nothing behind. It is on the Devices page under the app's name, and revoking it there
  ends its access key and its refresh token at once. It is used from the start, so the 10 minutes a new credential has
  ([0026](0026-cortex-sign-in-and-devices.md), #364) don't apply.
- **A connection lasts until it is revoked.** Its access key lasts an hour and opens `/mcp` only, at the address it was
  issued for. Its refresh token is replaced at each renewal. One used again a few minutes after it was replaced is a
  retry: the answer was lost, or the app renewed twice at once. Used later than that, it was copied, and the
  connection ends.
- **Only hashes are stored**, of codes, access keys and refresh tokens alike, as of every other credential.

### Any app, and what protects the board instead of a list

- **No list of allowed apps or callback addresses.** Any app the owner adds may connect. A list would have to know every
  app and every address each one uses, and would break for the owner the day an app moves its callback. It would
  protect little: it is the owner who adds the address to the app and signs in.
- **What protects the board** is the owner's sign-in with the passkey, the confirm page that says where the owner is being sent back to,
  and callbacks matched exactly against what the app registered. A loopback callback (`http://127.0.0.1`, `[::1]` or
  `localhost`) matches on any port, as [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252#section-7.3) asks for desktop
  apps.
- **The app's name proves nothing.** Whoever registers names the app. The confirm page shows it as unchecked, beside the
  callback's host, which is the part that says where the code goes. The Devices page shows it the same way.
- **A client metadata document is fetched with care**: https only, no address on a private, loopback or link-local
  network, checked after the name is resolved, no redirects, a few kilobytes and a few seconds at most. Its `client_id`
  has to be its own address.
- **Automatic registration is limited.** A stranger can't make many, and theirs can't crowd out an app's: one no
  connection uses is dropped a day after it was last made or allowed, and when the list is full the one idle longest
  makes room, never one just made or one a live connection uses. Codes, tokens and registrations have limits on tries from one address.

### What the app may do

- **A `connector` is what the owner talks to**, so it keeps the one thing no other credential has: passing on the owner's
  spoken yes with `approve_task` ([0030](0030-the-owner-approves-what-others-add.md)). A coding agent that connected this
  way could record approvals too. That is why the confirm page and the guide send coding agents to the Devices page for a
  `client` credential.
- **What the app is offered is one list.** It has the main tools, `merge_task_pr`, the Sail flag, the tier and the machine,
  `approve_task`, the automation tools, a machine's status and stopping a task. It leaves out the tools only a coding agent
  needs (threads, local review, linking a session, the social network), which can be added back one by one. It never
  has `get_session_transcript`, and no tool adds, removes or revokes a device.
- **Asking before a merge or a stop is each app's.** "Always ask" is a setting in the app, which the server can't see,
  and some apps have none. The tools say they change things and that the app should ask, and the server's own checks
  still apply. Which app did what is in the Logbook, taken from the credential and never from what the app says.

## Consequences

- Every new open path is named in the guard, as 0026 asks: the metadata, the authorization page, its confirm, the
  token and registration endpoints.
- Revoking a connector ends the app's connection at once, and the app has to be connected again, with a sign-in.
- Changing the public address breaks every connection: the issuer and the resource change. Changing the cookie secret
  or the owner doesn't: a connection is a device, like a `client`.
- An app the server can't reach, or that only speaks an older MCP without metadata, can still use a `client` credential
  in a header where it takes one (Antigravity's `headers`), without `approve_task`.
- A board on a computer has none of this: it has no sign-in and no public address.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| WorkOS issues the app's tokens (0025) | Every app would depend on WorkOS and its dashboard knowing the app, and revoking one would be a call to them |
| A list of allowed apps or callbacks | It has to know every app in advance and breaks when one moves; the owner's sign-in already decides who connects |
| A `client` credential pasted into the app | The apps the owner talks to take an address and sign in, not a token |
| A device at the confirm page | An app that never trades its code would leave a device behind |
| An access key that lasts as long as the connection | A key copied out of an app's logs would work until somebody noticed |
| Refresh tokens that end the connection on any reuse | A lost answer or two renewals at once would sign the owner out for nothing |
