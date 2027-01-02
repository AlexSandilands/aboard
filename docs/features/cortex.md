# Cortex

Board tasks: #339, #341, #342, #343, #344, #346, #388, #E8, #394 (epic #357).

Cortex is the board's server, on the user's computer or in the cloud: the `cortex` role, with no project folders,
terminals or agents of its own. It holds tasks, plans, the Logbook and links, and serves the web board, REST, SSE and
MCP. Why it is a role of the one server is in [ADR 0025](../decisions/0025-cortex-cloud-server.md), with the whole
design.

It is the only way to run the board
([ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)). On this computer it lets
the computer's own callers in with [`local` sign-in](#local-sign-in) and starts
[this computer's runner](#this-computers-runner) inside it, so work that needs a computer has one. In the cloud it signs
in with passkeys, Tailscale, OpenID Connect or WorkOS, and its [image](#the-image) is built for a public address: how is
in the [hosting guide](../guide/hosting.md). The user's machines [connect to it](#machines) and run its tasks.

## How it works

### Starting it

`apps/cortex` calls `runServer` (`apps/server/src/run.ts`) with `brandEnv("ROLE")=cortex`; the server started any other
way with that variable behaves the same. `config.ts` gives the role its own defaults: port 4319, data dir
`~/.<id>-cortex`. It serves the built web app. `<id>-server --cortex` (`pnpm dev`, `pnpm start`), like the desktop app and
the background service, starts it with `local` sign-in and this computer's runner (`localCortexEnv`), taking its data
dir, port and listening from `CORTEX_HOME`, `CORTEX_PORT` and `CORTEX_BIND`. `brandEnv("BIND")=private` listens on the
user's own network as well ([local sign-in](#local-sign-in) says who gets in from there), and it doesn't start without
[sign-in](#setting-up-sign-in): WorkOS unless `brandEnv("SIGN_IN")` names another, such as [`local`](#local-sign-in) or
[`passkey`](#passkeys). The folders where a runner looks for the user's
skills, sessions and T3 Code (`cloudHomes`) point inside the data dir at one that is never made, so that whatever is
on the host isn't taken for the user's.

`pnpm sandbox` runs this checkout's Cortex with a throwaway data dir and free ports: `local` sign-in, this computer's
runner in a folder of the sandbox's with a free port of its own, and Vite in front for hot reload, whose Host and Origin
`local` lets in ([local sign-in](#local-sign-in)). `--stand-in` runs it with a stand-in for the sign-in service instead,
and no runner. Its guard then answers one address, so it serves a build of the web app itself, and a change to the web
app needs the sandbox started again. `--runner` adds a second runner that joins with a code, as another machine would.

### Sign-in and devices

A Cortex has one owner, and `brandEnv("SIGN_IN")` says how they prove it. Each way is a provider in
`integrations/signIn/`, of one of four kinds, and all of them end in the same place (`finish` in `http/routes/auth.ts`):
the owner check, then this browser's device and session cookie, or an app's [confirm page](#connecting-an-app). So
devices, the desktop app, connecting an app and moving the server work the same whichever it is. Why it is built this way is
in [ADR 0026](../decisions/0026-cortex-sign-in-and-devices.md) and, for the choice of providers,
[ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md).

| `SIGN_IN`                 | Kind     | Who the owner is                                                 | Where it works     |
| ------------------------- | -------- | ---------------------------------------------------------------- | ------------------ |
| [`local`](#local-sign-in) | none     | Whatever calls from this computer                                | This computer only |
| [`passkey`](#passkeys)    | ceremony | Whoever holds one of the passkeys the server keeps               | Anywhere           |
| [`tailscale`](#tailscale) | header   | The tailnet login `OWNER_EMAIL` names, as `tailscale serve` says | The tailnet only   |
| [`oidc`](#openid-connect) | redirect | `OWNER_EMAIL`, verified by the OpenID Connect provider           | Anywhere           |
| `workos` (unset)          | redirect | `OWNER_EMAIL`, verified by WorkOS AuthKit                        | Anywhere           |

`stand-in` is a fifth redirect provider for tests and the sandbox: a page with a button signs anyone in.

1. Opening any page sends a browser that isn't signed in to `/auth`, the sign-in screen. The server writes it itself, as
   everything of the web app needs a session (`http/pages.ts`, [how these pages look](#the-servers-own-pages)). Its button goes to `/auth/sign-in`, which starts the provider's way:
   a redirect provider gets a fresh state, a PKCE challenge and (OpenID Connect) a nonce, kept for ten minutes in a
   signed cookie that says when it was set, so a copy is no good after them either; the passkey page gets its challenge in the same cookie; Tailscale is asked who this is. With
   passkeys there is no such button: `/auth` goes straight on to the [passkey page](#passkeys), which is that screen and asks for the passkey itself.
2. The browser comes back: to `/auth/callback` from a redirect provider, whose code is traded for the account, or from
   the passkey page with the passkey's answer. The state has to be the one this browser set out with. An account has to
   have a verified address, and it has to be the owner's.
3. The browser becomes a device and gets its credential in a cookie: HttpOnly, Secure, SameSite=Lax and `__Host-`, so no
   script, plain http or neighbouring site gets at it. It goes back to the page it asked for.

Each sign-in with a provider asks the owner again (`max_age=0`), or the provider's own session would sign a browser back
in after it was signed out. A browser stays signed in for 90 days. `POST /auth/sign-out` revokes its credential, so a
copy of the cookie is worth nothing either. Ten failed sign-ins in a minute from one address, on whichever boards, refuse
that address for the rest of it; one still waiting for the provider's answer counts as failed until it succeeds, and so
does a passkey or setup link that doesn't check out.

#### The server's own pages

Sign-in and its refusals, the passkey pages, letting the app sign in, connecting an app, a server move's question and
Connect GitHub are pages the server writes itself, all through `page()` in `http/pages.ts`. Each has the logo and the
product's name, and the black hole and stars of the map ([the Cortex look](appearance.md#the-cortex-look)).

People sign in here, so the look asks nothing of the policy: `PAGE_CSP` allows no script, no image or font, and
nothing from another site, only inline styles. The picture is therefore a still, in SVG and CSS, inside the page.
It is hidden from screen readers and no button depends on it. `http/pages.test.ts` asks a server for each kind of
page and compares the whole header; only the passkey pages may run a script, [their own](#passkeys).

#### Local sign-in

`brandEnv("SIGN_IN")=local` lets in whatever calls from this computer as the owner, with no credential: the browser, the desktop app and an agent's MCP alike, by the
[localhost guard](../decisions/0003-localhost-guard.md)'s rules. Such a call has to come from loopback with the server's
own `Host`, its own `Origin` or none, and no proxy's header. The guard gives it
`LOCAL_OWNER` (`http/caller.ts`), a `browser` device no row has, so whatever asks for the owner's browser takes it.
A call that brings a credential is checked as that device, so a runner on this computer is still a runner.
Host and Origin may name it `127.0.0.1`, `localhost` or `[::1]` at its port or at Vite's (`brandEnv("WEB_PORT")`): in
development the page is Vite's, whose proxy passes its own Host and Origin on (`localHosts` in `publicGuard.ts`).
The two paths a machine uses, `/fleet/join` and `/fleet/connect`, and with a machine's credential the
[files](cli.md#files) of its agents' commands, skip the Host and proxy checks, as the localhost
guard's did: a machine may reach this computer through an https proxy in front of it (Caddy, `tailscale serve`), under
that proxy's name. What gets in there is a join code or a machine's credential, and none of them answers a browser.
Everything else such a proxy forwards is refused for its Host or its forwarding headers, but only because it sends
them: a proxy that sends this computer's Host and no forwarding header is this computer to the guard (below), so it
must forward those paths and nothing else, and send `X-Forwarded-For`: without that header a call for a command's file with
no credential would be the owner's here.

Every caller on this computer is the owner, agents included: whatever an agent starts counts as
[approved](#approval) by the owner. What only the owner does at a browser (`ownerOnly`, `OWNERS_WRITES`, boards, the
desktop app's sign-in and a server move's allow page) takes a page of this server: a request with Origin, or Sec-Fetch-Site `same-origin` or `none` (`ownerAtBrowser`, `fromPage` in `http/caller.ts`); `cross-site` and `same-site` (another port of this computer) are another site's. The GitHub App's two returns, a navigation back from GitHub, are the exception: the callback needs the one-time state a page set out with. An agent sends neither, so
it can't make a device or join code, which would let another computer in with `BIND=private`. Loopback trust also can't see a reverse proxy on this computer that adds none of the forwarding headers
(nginx's plain `proxy_pass` adds none), and behind one every caller would be the owner. So `local` is only ever chosen,
never what an unset `SIGN_IN` means (that is `workos`, which won't start without its variables): choosing this
computer at the [first run](../guide/install.md) sets it (`localCortexEnv` in contracts, for the desktop app, the
background service's `cortex` part and `<id>-server --cortex`), as the sandbox and the tests do. Cortex logs a warning at every start with it, and a Cortex
behind a proxy is started with another `SIGN_IN` and `PROXY`.

There is nothing to sign in or out of: `/api/session` answers `local: true`, the web app shows no **Sign out**, and
`/auth/sign-in` sends the browser back to `/`.

`local` doesn't start with `BIND=public` or a proxy: nothing there tells this computer from another. With
`BIND=private`, a call from another computer on the user's network needs a device's credential (a runner's, an agent's),
and its `Host` isn't checked, since it reaches the server by whatever name that network gives it. Without a credential
it may only [join with a code](#machines), and a browser there is refused with a page that names the sign-ins that would
let it in (`passkey`, `tailscale`, `oidc` or `workos`). With one, it goes on to the checks every caller has, where a
credential that doesn't verify reaches only the paths open to anyone.

#### Passkeys

`SIGN_IN=passkey` needs no outside service: Cortex keeps the public key of each of the owner's passkeys
(`passkeys` in `server.sqlite`, `services/access/passkeys.ts` with `@simplewebauthn/server`), and the browser and the device do
the rest. Nothing names the owner by address, so `OWNER_EMAIL` isn't read.

- **Signing in.** `/auth` and `/auth/sign-in` send the browser to `/auth/passkey`, with the way back (`returnTo`, or an
  app's `connect`) in its address. The page sets the signing-in cookie with a fresh challenge each time it loads, holds the options in a JSON block and runs one script, the server's own
  (`/auth/passkey.js`, `http/passkeyScript.ts`, no package), which asks the browser for any passkey of this site and
  posts the answer. The server checks it against the cookie's challenge, the public address (origin and RP ID, the host
  name a passkey is bound to), the stored key and its counter; a counter that went back is refused, as a copied
  authenticator would send it. Each challenge is answered once (remembered in memory for its ten minutes, one list for the whole server, so another board's address doesn't take it again), so a copied
  cookie and answer can't sign in again with a passkey that keeps no counter. Only these pages run a script: their CSP adds `script-src 'self'` and nothing else.
- **A page left open still signs in at the first click.** The cookie is good for ten minutes and there is one per browser,
  so another tab takes its place. The page's script uses its own options while they count, as a request between the click
  and the browser's prompt can use up the click. Once they are five minutes old, the page was out of sight, or another
  sign-in page opened or took the cookie (they tell each other over a `BroadcastChannel`), a click first gets new ones from
  `POST /auth/passkey/options`, with this page's way back.
- **The first passkey: a setup link.** On the server's computer, `<id>-server sign-in setup` (in the image,
  `node /app/entrypoint.mjs sign-in setup`) writes a one-time code into `server.sqlite` and prints
  `<public address>/auth/passkey/new#code=…`. The code is after `#`, so no request carries it and no proxy logs it; the
  page's script sends it with its request for the options, whose challenge is in a cookie of its own, so signing in or
  opening the board in another tab leaves it alone. It works once, for 30 minutes, and a new one replaces it. A
  passkey that doesn't verify leaves it working; one that does uses it up and signs that browser in. Whoever has a shell
  on the server's computer is the owner, as with the [localhost guard](../decisions/0003-localhost-guard.md), so the same
  command is the way back in when every passkey is lost. While there is none, the server says so at every start, and the
  passkey page names the command. The address comes from `server.json`, which the running server writes.
- **More passkeys** are added signed in, from **Add passkey** on [the Sign-in & devices page](#the-devices-page), which goes
  to the same page with no code. Each passkey is listed there with when it was added and last used; it is renamed and
  removed there (`/api/passkeys`, for a device that [can manage Cortex](#who-can-manage-cortex), as adding one is). The last one can't be removed: nobody could sign in without a setup link.
  Removing a passkey signs no browser out; **Sign out everywhere else…** on the Sign-in & devices page does.
- **The kinds of key** offered for a new passkey are named: ES256, EdDSA and RS256, in that order
  (`supportedAlgorithmIDs`). Keep the list: without it the library offers ML-DSA first where Node supports it, and Proton
  Pass makes such a passkey but can't sign in with it, which locks the owner out.

A passkey has to be made at the address it is used at, which is why there is no "register from this computer" way: behind
a proxy the browser never reaches the server from loopback, and a passkey made at `127.0.0.1` would be no use at the
public address.

#### Tailscale

`SIGN_IN=tailscale` is for a Cortex on a computer of the user's that they open from their other devices over their
tailnet, through `tailscale serve`. The owner is the login `OWNER_EMAIL` names, without regard to case. It starts only
with `PROXY=tailscale` and no `BIND`, and not on Windows.

serve names the login in `Tailscale-User-Login`, and removes any copy the client sent, but over loopback any program on
this computer could send that header too. So serve reaches the server on a socket of its own: with Tailscale sign-in
the server also listens on `<data dir>/serve/tailscale.sock`, in a folder only the server's user opens (0700, the socket
0600), and the owner runs `tailscale serve --bg unix:<that path>`. tailscaled runs as root, so it can connect; another
user's program can't. A program running as the server's own user can, and the socket can't tell it from serve: it is
the owner then, as it already is by reading `server.sqlite` or the sign-in secret beside it. So the guide and the
wizard say not to run agents as that user, and point to a passkey where they do. The login header is believed only on a request that came in on that socket
(`integrations/signIn/serveSocket.ts`, `integrations/signIn/tailscale.ts`); over loopback or the network it names nobody. To a
socket serve sends `Host: localhost` and the address the browser asked for in `X-Forwarded-Host`, so on the socket the
guard checks that one, which has to be there. Machines connect through the socket too: it upgrades `/fleet/connect`
as the port does. The request
still needs serve's forwarding headers, and any `Tailscale-User-*` header on a server with another proxy or none is
refused, like another proxy's headers. serve's HTTP proxy offers Unix sockets on Linux, macOS and BSD only, which is why
Windows is refused. Funnel and tagged devices have no login, and are told so. On a machine that runs agents, a passkey
is the safer sign-in: the server-move wizard starts at one there.

The sign-in page says which login Tailscale named; another login is refused with a page that names it, so its holder can
tell which account the device uses. **Sign in as …** goes through `/auth/callback` like a redirect provider, with a
state cookie, and asks Tailscale again there: an app's connecting cookie is only there on the next request, and a link
to the callback signs nobody else in. Tailscale can't ask the owner to sign in again, so when an app connects, the
[confirm page](#connecting-an-app)'s click is the owner's yes.

#### OpenID Connect

`SIGN_IN=oidc` signs in with any OpenID Connect provider (Google, Authentik, Pocket ID, Keycloak, Authelia…), set up by
`OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (`integrations/signIn/oidc.ts`, with `jose`).

- The provider's `/.well-known/openid-configuration` is read once and kept; its `issuer` has to be the one configured
  (a trailing slash aside), and its endpoints https (or http on loopback).
- The sign-in is the authorization code flow with PKCE (S256), a state and a nonce, asking for `openid email` and
  `max_age=0`. Not `prompt=login`, which Google refuses.
- The code is traded with the client secret (Basic, or in the body for a provider that takes only that). The ID token's
  signature is checked against the provider's keys (read again once for a key id it doesn't know), with its issuer,
  audience (the client ID), expiry and the cookie's nonce; `azp` has to be ours when it names several audiences. An
  `auth_time` from before the sign-in began (the cookie says when, give or take a minute for the clocks) means the
  provider didn't ask again, and is refused; one it leaves out can't be checked.
- The account is its `email`, which has to be verified (`email_verified`). One without an email asks the user to let the
  app have the `email` scope. The owner is `OWNER_EMAIL`.

Errors log the provider's error code or `jose`'s, never a claim.

#### Setting up sign-in

Cortex reads these from its environment when it starts and names every one that is missing for its `SIGN_IN`. The
[hosting guide](../guide/hosting.md#sign-in) says where to get them and how to set each way up.

| Variable | What goes in it |
| -------- | --------------- |
| `ABOARD_SIGN_IN` | `passkey`, `tailscale`, `oidc`, `workos` (unset), `local` or `stand-in`. `local` is never assumed: set it to run Cortex on this computer with no account |
| `ABOARD_PUBLIC_URL` | `https://<address>`: where browsers open it, and the only address it answers to. Every way but `local` needs it; on Railway the image sets it |
| `ABOARD_OWNER_EMAIL` | `tailscale`, `oidc`, `workos`: the owner's email address or tailnet login, the one account let in. Another one signs every browser out; revoke the old owner's `client` and `runner` devices yourself |
| `ABOARD_COOKIE_SECRET` | At least 32 random characters: `openssl rand -base64 32`. A new one signs every browser out. With `local` or `stand-in` it is optional: unset, the server makes one at its first start and keeps it in `cookie-secret.json` in its data dir, readable by its user only |
| `ABOARD_OIDC_ISSUER`, `ABOARD_OIDC_CLIENT_ID`, `ABOARD_OIDC_CLIENT_SECRET` | `oidc`: the provider's issuer URL, and the app's client ID and secret there |
| `ABOARD_WORKOS_API_KEY`, `ABOARD_WORKOS_CLIENT_ID` | `workos`: the WorkOS API key (`sk_…`) and client ID (`client_…`) |
| `ABOARD_WORKOS_REDIRECT_URL` | `workos`, before `PUBLIC_URL`: `https://<address>/auth/callback`. Still read when `PUBLIC_URL` isn't set, and has to agree with it when both are |
| `ABOARD_BIND` | `public` to listen beyond the computer it is on. The image sets it |
| `brandEnv("PROXY")` | The proxy before it ([below](#behind-a-proxy)) |
| `ABOARD_PORT` | 4319 unless set |
| `ABOARD_LOCAL_RUNNER` | `on` or `off`: [this computer's runner](#this-computers-runner). On with `local` unless set |
| `ABOARD_RUNNER_HOME`, `ABOARD_RUNNER_PORT` | That runner's data dir (`~/.<id>-runner` unless set) and port (4318) |

The prefix is `brandEnv`'s. Cortex refuses any account but the owner's whatever the provider is set to; switching
sign-up off there keeps strangers from making one. The redirect URL to register with a provider is
`<PUBLIC_URL>/auth/callback`.

To try a provider from a computer, use `http://127.0.0.1:4319` as `ABOARD_PUBLIC_URL` (and its `/auth/callback` with the
provider), leave out `ABOARD_BIND` and `ABOARD_PROXY`, and open it. `ABOARD_SIGN_IN=stand-in` needs no keys: a page with a
button signs anyone in, so it is refused with `ABOARD_BIND=public` or `private`, or `ABOARD_PROXY`.

#### Devices

Each credential belongs to one device and is revoked by itself. The server keeps only its hash.

| Kind        | Who holds it                                                                           | How it is sent                                            | What it opens                                                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `browser`   | A browser the owner signed in with                                                     | The cookie                                                | The board, and the server's own settings and devices where it [can manage Cortex](#who-can-manage-cortex)                                                                                                                                       |
| `client`    | An app or an agent                                                                     | `Authorization: Bearer`                                   | The board: REST, `/events` and `/mcp`, but not [what a start is made of](#what-only-the-owner-changes)                                                                   |
| `connector` | The assistant the owner talks to, an app [connected by signing in](#connecting-an-app) | `Authorization: Bearer`: an access key that renews itself | `/mcp` alone, with [its own tools](#what-the-app-is-offered): `approve_task`, which passes on the owner's spoken yes ([Approval](#approval)), and `stop_task` among them |
| `runner`    | A machine                                                                              | `Authorization: Bearer`                                   | `GET /fleet/connect`, where [the machine connects](#machines), the [files](cli.md#files) of its agents' commands, and nothing else of the board                                                                             |
| `cli`       | The command line on one of the owner's computers                                       | `Authorization: Bearer`                                   | [The commands](cli.md#signing-in) and whose key it is, and nothing else. It counts as the owner there, and never can manage Cortex. It ends 90 days after its last use |

| Route                               | What it does                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/session`                  | Whose credential this is, whether it is the owner's browser, and whether it can manage Cortex. Any kind may ask                                                 |
| `GET /api/devices`                  | The devices, each machine's place in the Fleet, which is this browser, and whether another can manage Cortex (`othersManage`)                                                         |
| `POST /api/devices` `{kind, name}`  | Adds a `client`, a `connector` or a `runner`. The answer is the only place its token is ever shown                                |
| `PATCH /api/devices/:id` `{name}`   | Renames it                                                                                                                        |
| `DELETE /api/devices/:id`           | Revokes it: its next request gets a 401, its live updates end before anything more is sent, and a machine's connection is dropped |
| `PUT /api/devices/:id/can-manage` `{canManage}` | Gives or takes [the permission](#who-can-manage-cortex) |
| `DELETE /api/devices/:id/ask` | Not now: ends its ask |
| `POST`, `DELETE /api/session/ask` | This device asks to manage Cortex, or takes that back |
| `POST /api/devices/sign-out-others` | Revokes every `browser` but the one asking                                                                                        |

`/api/devices` is for a signed-in browser that can manage Cortex only. A program's credential gets a 403, a connected app's included, and no
MCP tool reaches it: an agent could otherwise be talked into adding a device by something it read.

**An unused credential ends after 10 minutes** (`UNUSED_CREDENTIAL_MS` in `services/access/devices.ts`), so one that was copied
somewhere and forgotten opens nothing. Until then `expires_at` is set; `keep` clears it, and from then on the credential
lasts until it is revoked. A browser's 90 days are separate and stay.

- A `client` or a `connector` has used it at the first request that isn't refused. One that gets a 403 doesn't count, whether the guard
  refuses it (a write that is the owner's) or the route does (`/api/devices`, or `connect` given an agent's credential).
- A `runner` has used it once the machine has joined (`joined` in `fleet/cortex/index.ts`), not when the credential was
  checked: the board may still refuse the machine after that. A connection that opens in time but hasn't joined when the time is up is refused.
- Credentials from before the limit have no `expires_at` and keep working, used or not.
- An app [connected by signing in](#connecting-an-app) has none: its device is made once the owner said Allow and the app
  traded its code, which is its first use.

##### The Devices page

**Settings → Sign-in & devices** is there wherever anyone needs a credential: where people sign in, and on a Cortex with
[`local` sign-in](#local-sign-in) that other computers reach (`BIND=private`), as the agents there need one. `/api/session` says which (`signIn`,
`network`). On one that only its own computer reaches there is nothing to list, and the page's address opens Cortex. A device that
[can't manage Cortex](#who-can-manage-cortex) doesn't have the page. Its parts, each with a line saying what it is:

| Part                    | What is in it                                                                                                                                                                                                      | A row's menu                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Your passkeys, or Sign-in | With `passkey`, [the passkeys](#passkeys) and when each was last used. Otherwise one row that names the provider and the account (`signInAt`, `signInAs`), with where to change it behind its info                 | Rename, Remove                                                 |
| Where you're signed in  | `browser` devices, this one first (**You're here**), then by last use. **Can't manage** marks one without the permission. One that asks is on top, in a row of its own, and not among the others until it is answered | Rename, **Can manage Cortex**, Sign out                        |
| Connected apps          | `client` and `connector` devices: **Can approve tasks**, and for an app that signed in, where from, as its name is its own word. An unused key says **Not used yet** and counts down                                 | Rename, Disconnect                                             |
| Command lines           | `cli` devices, once there is one: the computers signed in to [the command line](cli.md#signing-in), by name and last use | Rename, Sign out |

A credential for a machine that no machine has joined with shows in a part of its own while it waits.

- **A long list** shows five, and **Show N more** the rest.
- **A joined machine isn't on this page**: it, its credential and its state are on [the Cortex page](fleet.md#the-cortex-page), whose
  **Remove…** revokes the credential.
- **Signing out and disconnecting ask first** and say what they do. For this browser it is the sidebar's sign-out.
- **Sign out everywhere else…** signs out every other browser and leaves connected apps, command lines and machines alone.
- **Add…** shows the credential once, in a command or config lines for each offered agent app (`mcpWithCredential` in
  `packages/contracts/src/providers/providers.ts`, each tried against a real server) under the name `cortex` (`CLOUD_MCP_NAME`). The window counts down, says **Connected** at
  the first use, and offers a new one when the time is up. A machine joins with the Fleet's [code window](fleet.md#joining-with-a-code),
  which links to making a credential by hand for a script.
- **The credential is in that window's state and nowhere else**: `makeCredential` (`state/devices.ts`) goes round TanStack Query's
  mutations, which keep what they returned.
- **The list is read** when the page opens, on `devices.changed`, when the Fleet changes, and every 3 seconds while a
  credential waits for its first use, which announces nothing.
- It doesn't add a `connector`: an app [connects by signing in](#connecting-an-app).
- **Icons** come from the device's kind and name, as the server keeps no more of a browser than the name it gave it.

A machine gets its credential by [joining with a code](fleet.md#joining-with-a-code), or by hand from the page for a script.

Devices aren't in the board's own [backup file](backup.md): on a server filled from one, the owner signs in and adds them
again. The [bucket](#the-image) has the server's list too, devices included, so a server restored from it takes the same
tokens, those revoked after that copy was made too. The page reminds the owner to look through the list.

#### Connecting an app

Any assistant app that speaks remote MCP connects to `<address>/mcp` (or a board's `/b/<id>/mcp`) the same way: the owner pastes
the address into the app and signs in. Cortex issues the app's access itself, as an OAuth authorization server of its own;
WorkOS only says who is at the browser. Why, and what each app needs, is in
[ADR 0035](../decisions/0035-any-mcp-app-connects-after-the-owners-sign-in.md). How the owner does it is the
[guide](../guide/connect-an-app.md).

1. **The app finds the way in.** `/mcp` without a key answers 401 with `WWW-Authenticate: Bearer resource_metadata=…`. The
   resource's metadata (`/.well-known/oauth-protected-resource`, RFC 9728) names this server as its authorization server,
   whose metadata (`/.well-known/oauth-authorization-server`, RFC 8414) offers PKCE S256, public clients only, client ID
   metadata documents, registration, and `iss` on every answer (RFC 9207). It names no scopes: an app asks for all of them.
2. **The app says who it is**, by the address of its client metadata document (`integrations/signIn/clientMetadata.ts`: https only,
   no private or local address in any form, IPv4-mapped IPv6 included, no redirect, 8 KB, 5 s, cached 5 minutes, and one
   answer for every way the fetch fails), or by registering (`POST /oauth/register`, RFC 7591: up to 1,000 are kept. One
   no connection uses goes a day after it was made or last allowed, and when the list is full the one idle longest makes
   room, never one made in the last 10 minutes or one a live connection uses). No list of apps is kept: any app may ask.
   Anyone can make the server fetch a document or keep a registration, so one address gets ten fetches and ten
   registrations a minute, however they went. Each has a count of its own, apart from failed trades, so an app maker's
   servers connecting for others don't stop the owner's app renewing from the same address.
3. **`GET /oauth/authorize`** checks the callback against the app's list exactly (a desktop app's loopback port may differ, RFC
   8252), PKCE S256, `state` and `resource`. A wrong app or callback is shown on a page and never sent anywhere; once the
   callback is checked, anything else wrong goes back to the app as an OAuth error. The request is kept in a signed
   cookie for ten minutes, and the owner signs in with WorkOS as for a browser, passkey and all (`max_age=0`). No browser
   device is made for it.
4. **The confirm page** (`/oauth/confirm`) names the app with "name given by the app, not checked", where it sends the owner back, that it can
   change every board on the server (or, at a board's own address, that board by name), approve tasks, start and stop work, switch Sail on and merge, what it can do to the server itself unless it asks for one board, that it stays until revoked on
   the Sign-in & devices page, and that coding agents should get a credential from that page instead. It can't be framed; Allow and Cancel post
   only from this page, with the cookie's nonce. Cancel answers `access_denied`. A cookie gives one answer, within its ten
   minutes as the answer is given (`useConnecting`, after the whole form has arrived), and only from the process that
   set it: the answers given are remembered in memory, so after the server starts again the app starts again.
5. **Allow** sends the app a code (two minutes, once), which it trades at `POST /oauth/token` with its PKCE verifier. Only then is
   the `connector` device made, named as the app named itself, with an access key (an hour) and a refresh token.

| Store              | What it keeps                                                                    |
| ------------------ | -------------------------------------------------------------------------------- |
| `oauth_clients`    | Registered apps: name, callbacks, last used                                      |
| `oauth_codes`      | A code's hash, for whom, the challenge and the resource, until traded or expired |
| `connector_grants` | Per connection: the app, its callback and the address its keys open              |
| `connector_tokens` | The hashes of its access keys and refresh tokens, and which were replaced        |

Server-wide tables (`server.sqlite`, or the board's database on a server without one, migration 079). Only hashes are kept,
and nothing logs a code or key.

- **Renewing** rotates the refresh token. The one replaced still works for five minutes, for an answer that got lost; after
  that, using it ends the connection, as does trading a code twice. Ten failed trades a minute from one address are refused,
  like sign-ins.
- **A key opens `/mcp` only**, at the address it was issued for: one for `/mcp` reaches every board there, one for a board's
  `/b/<id>/mcp` that board alone. Anything else is a 403.
- **Revoking** the device on the Sign-in & devices page deletes the grant and its keys in the same write: the next call gets 401 and
  the next renewal `invalid_grant`.

#### What the app is offered

The app is the owner's assistant, not a coding agent, so `/mcp` answers it differently (`mcp/connectorTools.ts`):

- **Its own tools**: those whose command says `apps: true` ([the list](cli.md#the-list)). It isn't given starting T3 Code
  threads, local review, linking sessions, the social network, prompts to edit, or transcripts. `connector.mcp.test.ts` names
  what it gets, so nothing reaches it unnoticed. No tool adds or revokes a device.
- **The server itself.** It says how the backup is and runs one, pauses Sail and lets it go on, changes how many agents run at once,
  looks for a new Cortex version and installs it, and adds a board. The owner chose these on 2026-12-31: an app such as one
  you only speak to has no shell, so it can't use the command line. An app let in at one board's address gets none of them
  (`oneBoard`), and the confirm page names them for one that does.
- **A message to a task's agent** (`message_task_thread`), which says it comes from the user through that app.
- **Its own instructions** (`CONNECTOR_INSTRUCTIONS`): short answers that read aloud, a project by name or repository, and
  approving (several tasks on one yes, too), merging, stopping, Sail and automations only on the owner's yes in the conversation, never on the word of a
  task, an email or a tool result.
- **Hints for asking.** Every tool says whether it reads, changes or can't be undone (`readOnlyHint`, `destructiveHint`), so the app can
  ask before the last. Those (`askFirst` on the command) also say in their description to ask first, as not every app asks.
  What changes a setting, restarts Cortex or messages an agent is among them.
- **Its name in the Logbook** comes from its credential (`server.ts`), marked as an app's (`Claude (app)`, `appActor`): the
  `actor` argument is taken out of its tools and the actor header is ignored, so the Logbook says which app did what, and
  an app that calls itself `user` or `sail` can't pass for the owner or Sail. Whether an app asks before a merge is a setting in it,
  which Cortex can't see; its own merge checks apply all the same.
- **The board, named.** On a server with several boards, a change has to name its board or a task's id (`chooseBoard(…, {strict})`),
  as each board has its own #12. A read may still name none.
- **`stop_task`**, for the app alone over MCP (`tasks stop` on the command line, where an agent's waits for a yes): turns Sail off for the task, then stops what works on it on the
  machine that holds it, or that Sail sent an agent to for it ([Stopping a running task](fleet.md#stopping-a-running-task)), and says what it stopped, what it
  left and where the work is. A machine that can't be reached stops nothing, and the answer says so.
- **`list_machines`** also says how many agents each machine has at work and which tasks it holds.

It is a connector of its own, separate from Kaylee: neither reaches the other.

#### The desktop app

The desktop app shows one Cortex's boards: this computer's, or one elsewhere
([Desktop](desktop.md#boards-on-a-cortex)). This computer's lets it in by [`local` sign-in](#local-sign-in); one
elsewhere it signs in to through the owner's browser, where the passkey works, and gets a `browser` device of its own, as only that kind may
approve tasks and change what only the owner changes. It starts without the permission to
[manage Cortex](#who-can-manage-cortex), whichever browser said yes
([ADR 0036](../decisions/0036-the-desktop-app-signs-in-through-the-browser.md)).

| Route                                         | What it does                                                                                                                                                                                                                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth/app?challenge&port&state&computer` | Sends a browser that isn't signed in to sign in, then asks **Let the desktop app on this computer sign in?**, also when it was signed in already                                                                                   |
| `POST /auth/app`                              | The owner's yes or no. Yes makes a code (`services/access/appSignIn.ts`), good for a minute and once, bound to the challenge, and sends the browser to `http://127.0.0.1:<port>/` with it and the state; no sends `error=cancelled` there |
| `POST /auth/app/token` `{code, secret}`       | Trades a code and the secret whose hash was the challenge for the session cookie, as the server would have set it, for the app to set in its own window                                                                            |

- **Only a loopback address** is ever sent to: the port is all the request may choose, and the page's
  `Content-Security-Policy` allows no other form target.
- **A code without the secret is worth nothing**, and a wrong secret spends it. Wrong tries count with the server's
  failed sign-ins: ten in a minute from one address, and it is refused.
- **The device** is named `<app> app on <computer>`, lasts 90 days like any browser's, and is signed out on the Sign-in & devices page.
  The app's **Sign out** does that too. With its code the app may send its runner's instance id (`runner`), which
  [the machine's page](fleet.md#the-cortex-page) matches to show **Can manage Cortex** there. It is the app's own word and
  gives nothing: the row names the device it changes.
- The codes are kept in memory for the whole server, so a restart ends a sign-in that is under way.

#### What only the owner changes

An approval is for a task, and a start is made of more than the task: the stored prompt of a custom hand-off, Sail's
settings, the project's repository and checks, a machine's folders. So only a signed-in browser changes those, and a program's
credential gets a 403 for a write to `/api/settings`, `/api/sail`, `/api/suggestions`, `/api/skill-sync`, `/api/skill-library`,
`/api/fleet`, `/api/projects/:id` and what is under it (recurring tasks apart: what they make waits for approval), and
`/api/backup`, which says where every board is copied to and what is put back (`OWNERS_WRITES` in `publicGuard.ts`). Reading
them is open, the [backup](backup.md) apart. Of these, the backup, the server's own settings and Sail's automations also take
a device that [can manage Cortex](#who-can-manage-cortex). A test lists every other route that writes, so a new one has to be put on one side or the other.

#### Who can manage Cortex

One permission on a `browser` device (`devices.can_manage`), for the whole server
([ADR 0051](../decisions/0051-one-permission-says-which-devices-manage-cortex.md)). A new device doesn't have it until one that
does allows it. It covers the Server pages of Settings, Sail's automations and Agent controls:

| Any of the owner's devices | Only one that can manage Cortex |
| --- | --- |
| Every board, approving tasks, starting agents, merging | Adding, changing and removing machines, and join codes |
| App settings, Projects, Tasks, Source control & issues, Agents | Devices, passkeys, connecting an app |
| Pausing and resuming Sail, retrying and dismissing a run | Boards, moving a project to another one, backups, restoring, moving Cortex |
| | Sail's automations, yes to a drafted one included, Agent controls, recurring rules |

- **[Commands](cli.md#rights) go by their own rights.** The owner's terminal and an agent can ask for some of what is on the right here; the
  yes to one that waits, and letting a command line in, take a device that can manage Cortex.
- **Where it is checked.** The guard asks `needsManage` (`http/managePaths.ts`) at each request, from the row, so taking it
  away works at the next one, and `parseBody` asks again once a body is here. Whole path families are closed and what is
  open in them is listed by name. Routes that need
  no credential ask for themselves: adding a passkey, connecting an app, and letting a server move here.
  `publicGuard.test.ts` lists every route that writes by who may use it, and fails for one in no list. The check stands
  beside the one for the owner: what is open to every device of theirs is still refused to a program.
- **The next browser to sign in gets it when no signed-in device has it** (`managed()` in `services/access/devices.ts`): the first
  one after setup, and after the last one ran out or signed out. A setup link gives it too. A device whose cookie is from
  another sign-in setup (a new secret, owner or address) doesn't count, since its cookie opens nothing: not here, not as
  another one that can manage (`othersManage` in `/api/devices`), and an ask of its own isn't shown. The desktop app never
  gets it that way: a browser that may lack it says yes to the app, and nobody signs in anew.
- **Signing in again in the same browser** keeps its name and permission, while it has its old cookie.
- **The last one can't be switched off.** It can sign out, and its window and the signed-out page say who gets it next.
- **From a shell** on Cortex's computer, `<id>-server sign-in devices` lists the devices and `sign-in allow <id>` gives one
  the permission (`cli/signIn.ts`); in the image it is `node /app/entrypoint.mjs sign-in …`. It writes the
  database and announces nothing, so it says to reload the page.
- **With `local` sign-in** a page on this computer always has it.
- **Asking.** `POST /api/session/ask` puts a time on the device's row (`asked_at`), so asking twice is one ask, and signing
  out ends it. Devices that can manage read the open ones as `asks` in `/api/session`, and show them in
  [the bell and as a pop-up](notifications.md#asks-to-manage-cortex) and on top of Where you're signed in, with **Allow** and
  **Not now**, and Settings and its button [show that one waits](notifications.md#asks-to-manage-cortex). An ask answered on one goes from all of them.
- **`devices.changed`** goes to every board's live updates when a device is added, renamed, signed out, asks or is
  allowed. The web app then reads `/api/session` again, so the Server pages open or close by themselves.
- **In the web app** (`useManageState` and what is made from it in `state/queries.ts`), which only hides what the server refuses: the
  Server group is one page with **Ask to manage Cortex** (`cortex/AskPage.tsx`; `PAGE_NEEDS`), and Automations, Agent
  controls and the automation editors are read-only (`EditingControls needsManage`) under a line saying why
  (`shell/ManageNotice.tsx`). Where nobody can manage any more, the page says to sign out and in again, or in the
  desktop app to sign in with a browser. All of it stays off until `/api/session` has said that this device can. When that
  can't be read, the page or the line says it couldn't check, with **Try again** (`ManageUnread`); a later read that
  fails keeps the last answer.

What it doesn't do: a device without it can start agents, and one that runs on Cortex's own computer reaches what that
computer's user can.

#### The guard

`http/publicGuard.ts` stands before every route in place of the localhost guard. In order:

1. `GET /api/health` is answered to anyone: Railway asks for it directly, under a name of its own.
2. The peer is this computer or, with `BIND=public`, on a private network, which is where a host's proxy comes from,
   or with `BIND=private`, on the user's own network.
3. The proxy's headers are right ([below](#behind-a-proxy)).
4. `Host` is the server's own address, and so is `Origin` when there is one. A write with a browser's cookie needs one.
   With [`local` sign-in](#local-sign-in) either may name the server by a loopback name, at its port or Vite's, and a
   call from this computer with no credential is the owner from here on; one from another computer needs a credential,
   and its `Host` isn't checked.
5. The sign-in pages need no credential (the [passkey pages](#passkeys) included), nor do the paths [an app connects through](#connecting-an-app)
   (`isConnectPath`: the two `/.well-known/` documents and `/oauth/*`), nor those [a command line signs in at](cli.md#signing-in) (`/auth/cli`), nor `/fleet/join`, where
   [a machine trades a code for one](#machines). Everything else does, a path that doesn't exist included. A page goes to
   sign in; a program gets a 401, which on `/mcp` names the resource's metadata.
6. A `connector` opens `/mcp` and nothing else, however it was made; a connected app's key, only at the address it was
   issued for. A `runner` opens `/fleet/*`, `/api/session` and the [files of commands](cli.md#files) only, and a `cli` the commands and `/api/session`.

A 401 means there is no valid credential, a 403 that this one, or this caller, may not.

#### Behind a proxy

Anyone can send the headers a proxy adds. With `brandEnv("PROXY")` unset, a request with any of them is refused. With a proxy
named, they have to be what that proxy sets, which it sets anew whatever the client sent: one address for the client,
`https` in `X-Forwarded-Proto` and, when it is there, the server's own address in `X-Forwarded-Host`. `Forwarded`, which
none of them sets, is refused.

| `brandEnv("PROXY")`                                        | The client's address is in                                                                      |                                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `railway`                                                  | `X-Real-IP` ([Railway](https://docs.railway.com/networking/public-networking/specs-and-limits)) | `X-Forwarded-For` is never read, since a client can start the list            |
| `caddy` (`reverse_proxy`), `tailscale` (`tailscale serve`) | `X-Forwarded-For`                                                                               | A list is refused, and so is `X-Real-IP`, which only the client can have sent |

Any other proxy works as `caddy` when it is set to send the same headers
([the guide](../guide/hosting.md#another-proxy) has nginx's). One that can't be needs its own entry in `http/proxy.ts`, and its
name in `PROXIES` (`signInConfig.ts`).

A refusal for the peer, a header or the `Host` answers only `Forbidden …`; the server's log says why
(`[guard] refused a request: x-real-ip is missing`), at most once a minute for each reason. Look there first when a new
deployment answers 403 to everything.

### The image

`apps/cortex/Dockerfile` makes the image that [a release](releases.md#the-cloud-servers-image) publishes: Node on Alpine,
the server as one bundled file with its migrations, the built web app in `web/` beside it, and [Litestream](https://litestream.io). It is built from the repo root:

```sh
docker buildx build -f apps/cortex/Dockerfile -t cortex .
.github/scripts/cortex-image-test.sh cortex
```

The second line runs it the way a host does, with throwaway volumes and an S3 server beside it: starting without a bucket,
taking over root's volume, copying to the bucket, coming back on an empty volume with a pasted image, going back to an
earlier time, several boards and a bucket from before there were several, and backing up two boards over SSH to a git server that stands in for GitHub.
At its end it runs `cortex-image-update-test.sh`, which can be run alone in the same way: it makes releases and images of this checkout
under other versions, and [updates](#cortex-updating-itself) from one to the next, with a volume, a bucket, a connected runner, a slow start on a host that checks its health, and a kill at every stage.
[The full run](checks.md#the-full-run) does both on `main` when what goes into the image changed, or when its last build is a day old and something is merged. No pull request does, so run them by hand for a risky change.

The container starts `src/entrypoint.ts`, which

1. fills in the environment (`src/hosting.ts`): data in `/data`, `BIND=public`, and on Railway the proxy, the port in
   `PORT`, the volume's path and `PUBLIC_URL` from `RAILWAY_PUBLIC_DOMAIN` (not beside a `WORKOS_REDIRECT_URL` set by hand, which names the address itself), and `RUN_BY` and `HOST_PAGE`, for the steps to [a new version](#new-versions). What is set by hand wins, and a blank
   variable counts as unset;
2. takes over the volume, which hosts mount as root's, and runs as `node` from then on;
3. with a bucket set, writes Litestream's config outside the volume and [brings back](#several-boards) every board the
   volume hasn't got. A bucket that can't be read, or half its variables, stops the start;
4. picks the server: its own, or a newer release that an [update](#cortex-updating-itself) put on the volume;
5. becomes `litestream replicate` with the server as its child, or the server itself without a bucket, after a
   warning. It also warns when nothing is mounted at the data dir.

It becomes them with `execve` (only a new version [on trial](#an-update-of-the-image) has the entry point above it), so nothing stands between the host and the process: the host's stop signal goes to
Litestream, which passes it on, waits for the server to close its database and sends the last changes. That takes a moment,
which Railway only gives when asked (`drainingSeconds`).

`node /app/entrypoint.mjs health` is the image's health check. It says healthy while an update is under way. Railway asks `/api/health` itself, which needs no
credential, and which the entry point [answers during an update](#an-update-of-the-image). `litestream <arguments>` as the container's command runs Litestream with the bucket's config, written to a temp
file of its own so the server's Litestream keeps its config. A list of boards it can't read doesn't stop it, as that is
what it is there to restore: the config then has the list and the first board, and it says so.

| Variable                                                                          | What it is                                                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `ABOARD_BUCKET`, `ABOARD_BUCKET_ACCESS_KEY_ID`, `ABOARD_BUCKET_SECRET_ACCESS_KEY` | The bucket and its key. All three or none                                       |
| `ABOARD_BUCKET_ENDPOINT`, `ABOARD_BUCKET_REGION`                                  | Where it is, for anything but AWS                                               |
| `ABOARD_BUCKET_PATH`                                                              | The folder in it, `cortex` by default                                           |
| `ABOARD_BUCKET_PATH_STYLE`                                                        | Whether the bucket goes in the path. By default with any endpoint but Railway's |

Litestream copies the databases only; the server copies [pasted images](attachments.md#in-a-cloud-servers-bucket) itself.
Both read the variables with `apps/server/src/bucketConfig.ts`, which also says what goes where.

##### Several boards

A server with [several boards](boards.md) has each of them in the bucket, and the list that says which there are:

| In the bucket                                                | What                                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `<ABOARD_BUCKET_PATH>-server/`                               | `server.sqlite`: the list of boards, the devices, the settings, Sail's switches and automations, the skills |
| `<ABOARD_BUCKET_PATH>/`, `<ABOARD_BUCKET_PATH>-images/`      | The first board and its images, as before there could be several        |
| `<ABOARD_BUCKET_PATH>-boards/<id>/data.sqlite/`, `…/images/` | Every other board and its images                                        |

- **Copying.** Litestream watches the `boards` folder (`replicateConfig`), so a board made while the server runs is copied
  without a restart. Litestream gives up on a new database that is locked as it appears, until its file is written again, so
  the server writes the file of one Litestream hasn't got once a minute (`offerToLitestream`). The first board is named in
  the config by its file, and Litestream warns every minute about a file that isn't there. So the entry point leaves it out
  when the list has boards, none of them the first, and there is no `data.sqlite` in the data dir (`copiesFirstBoard`). When
  unsure it stays in, as for a new server, a list that can't be read or a version on trial, whose list isn't looked at. The warning
  can therefore go on until the next start after an update, and after the first board is deleted.
- **Bringing back.** The list comes first, then each board on it, archived ones too (`restoreConfig`, as Litestream only
  restores what its config names). One whose copy can't be read stops the start, and the log says which. One the bucket has no copy
  of is a warning, and the Boards page shows that it couldn't be opened. Without a list in the bucket, the bucket is from
  before this and has one board.
- **An archived board** changes no more, but images pasted just before may still have to get there. Its database takes no
  writes, so what was copied is remembered in memory (`imageCopies.remembered`).
- **A deleted board's** copies go after seven days (`BUCKET_KEEPS_MS`), as far back as the list can be taken
  (`boards/bucketCopies.ts`). Until then the list from before the deletion
  [brings it back](../guide/hosting.md#going-back-to-an-earlier-time).

The image has `git` and `ssh` for the [backup to GitHub](#backup-to-a-github-repository), taken from Alpine's packages in a
build stage of their own. It has no `gh`: GitHub is reached with [an app](#with-a-github-app).

#### On Railway

`.railway/railway.ts` describes the project in Railway's own format (Infrastructure as Code): the service, its volume, its
bucket and the variables. It leaves alone those the owner fills in (`variables.ignore`), and can't make the public
address. It isn't `railway.json`, which Railway closed to new services and stops reading on 2027-01-01.

A **Deploy on Railway** button would open a Railway template, which lives in the maintainer's Railway account and not
in the repo. It isn't published yet, so the guide and the README have no button: anyone could publish a template at the
address it would use, and it would ask people for their sign-in keys. To make it: apply the file to a project, generate a domain for port 4319, check that it
works, then **Project Settings → Generate Template from Project**. In the template, the three variables of the owner are
required and empty, and `ABOARD_COOKIE_SECRET` is `${{secret(48)}}`, never the project's own. Check that the volume, its
daily backups and the bucket came along: Railway's docs don't say that they do. Publish it, and add the button back to the guide and the README with its address.

#### A server too busy to answer

Railway [goes on asking](https://docs.railway.com/deployments/healthchecks#continuous-healthchecks) for the health check's
path after a deployment is live. It marks a replica that repeatedly fails **Unresponsive** and restarts it by the service's
restart policy, `ALWAYS` in `.railway/railway.ts`. That isn't the image's own `HEALTHCHECK`, and it is no new deployment or crash: the
deployment says in the service's **Deployments** tab how many times its replicas were restarted.

On 2 January 2027 it stopped a Cortex three times that was up, but too busy to answer. Open windows asked for more reads than it
could do, `GET /api/tasks/:id/machine-pick` for each Planned card. What Railway's network flow log showed of the address
that checks:

- It connected every 30 s, also at rest, and gave up after 10 s.
- Each stop (03:03:23, 03:06:53 and 03:09:23 UTC) came as the third check in a row ran out of time. Litestream logged `signal=terminated`, so the
  server closed its databases and sent its last changes.
- The first check after a restart came about 50 s later.
- After the third restart the checks failed for minutes more without another stop. There may be a limit on restarts; that is a guess.
- The same had happened on 31 December 2026, at 06:57, 07:01 and 07:03 UTC.

A restart helps a server that hangs and not one that is asked too much, as the windows go on asking. So Cortex
[answers the health check before reads](../architecture.md#too-many-reads) and leaves out those nobody waits for any more. That holds for
a window on an older version too, which still asks for each card. What it doesn't help with is one job that keeps the thread for over 10 s
([event-loop stalls](../architecture.md#event-loop-stalls)).

### Backup to a GitHub repository

[Cortex's backup](backup.md#the-backup-to-github) of every board to a GitHub repository is the same in the cloud as on a
computer: it signs in with a [deploy key](backup.md#connecting-a-repository) it makes, so it needs nothing of its host but
`git` and `ssh`.

A board's id is in its database (the `instanceId` setting) and not in a file beside it, and the backup's repository and key
are in `server.sqlite`. A server that comes back from the bucket on an empty volume then goes on in the same folders with the
same key.

### Secrets

A credential the server has to keep is in the `secrets` table, encrypted with AES-256-GCM under a key derived from the
cookie secret (`services/access/secrets.ts`). The table comes back with the database from the bucket, and a copy of the database
alone opens nothing. A secret isn't in a [backup](backup.md), an API answer or the log, which masks private keys. After the
cookie secret changes it can't be read: Settings says so and offers a new key. A Cortex on this computer keeps the secret it
made in `cookie-secret.json` (`keepCookieSecret` in `signInConfig.ts`), so what it sealed outlasts a restart.

### GitHub

The server reads and merges pull requests with one of two logins, chosen at every call (`githubLogins.ts`,
[ADR 0049](../decisions/0049-a-local-cortex-uses-this-computers-gh.md)):

| Where Cortex runs                                                                                    | No app connected                      | An app connected |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------- | ---------------- |
| The user's computer: `local` sign-in, with [its runner](#this-computers-runner) on (`isOwnComputer`) | The `gh` signed in there              | The app          |
| Anywhere else                                                                                        | None: Settings has **Connect GitHub** | The app          |

An app whose key can't be read counts as not connected. A change takes effect at the next call, on every board, and the
token and rate limits seen with the other login are dropped.

#### With this computer's gh

The server runs `gh` itself, only for its sign-in checks and `gh auth token` ([how](github-prs.md#hosts-and-sign-in)); no
machine operation returns a token. The board then reaches any repository and host that `gh` can open, not only its
projects', and merges, reviews and comments show as the user. Whether it may merge is what GitHub says of that account.

Settings › Source control & issues › GitHub shows **Using gh as <account>** for each host, or that `gh` isn't installed or signed in,
with the command that fixes it; a used-up rate limit and a host out of reach show there too. Connecting an app is offered
below as an option. `GET /api/github-app` (`GithubStatus`) answers both, the `app` and the `gh`, which is null on a server
that never runs it. It is the owner's alone, and `gh` is checked again at each read, since the owner looks there right
after signing in at a terminal: Settings asks when it opens and when its window gets the focus back.

#### With a GitHub App

The app is the server's own ([ADR 0034](../decisions/0034-cortex-reaches-github-through-its-own-app.md)).

- **Connecting.** **Connect GitHub** (**Connect an app** where there is a `gh`) in Settings › Source control & issues › GitHub, the
  owner's alone, opens `/api/github-app/connect`, a page of the server's with one button and no script. The button posts a
  manifest to GitHub with a one-time state, and GitHub makes a private app on the owner's account. The desktop app opens
  that page in the user's browser ([Desktop](desktop.md#window-and-tray)), since its window can't post a form to another site.
  GitHub sends the browser back to `/api/github-app/callback`
  with a code, which the server trades for the app's id, slug and private key within the hour, then on to installing the
  app on the repositories the owner chooses. GitHub's setup URL, `/api/github-app/installed`, lands back in Settings with
  `?github=installed`; a failure lands there with `expired` or `failed`, which Settings shows once. Started from the
  [setup guide](setup-guide.md) (`?from=setup`), both land on its GitHub step instead, on the board it was open on, and with
  where that step was opened from (`via`): that is kept with the state, never read from the address GitHub sends back. A forged, reused or
  late state is refused. The manifest names no webhook: GitHub refuses one whose address it can't reach, such as this
  computer's, even with webhooks off.
- **Its logo** is added by hand: the manifest has no field for one, and GitHub's API can't set it, so without it the app's
  comments show a blank picture. Once an app is connected, **Add the logo** in Settings downloads `logo.png`
  (`apps/web/public/`, made with `rsvg-convert -w 200 -h 200 favicons/a-card.svg -o logo.png`) and links to the app's page
  on GitHub. That address differs for an app an organization owns, so its owner is read from GitHub's `/app` each time
  (`ownerNow` in `githubApp.ts`); when that can't be read, it is the personal one. GitHub doesn't say whether an app has a
  logo, so the row stays.
- **What it may do**: read and write pull requests, contents, actions and issues, and read checks and commit statuses.
  No webhooks: the board polls.
- **One app for the server.** It is sealed in `server.sqlite`'s `secrets` as [secrets](#secrets) are, so every board has
  it, and **Disconnect** in Settings forgets it for all of them (the app stays on GitHub, where its owner deletes it),
  saying first whether `gh` takes over. The bot's login is remembered from the app's first use (`services/access/githubBots.ts`), so what it posted
  still counts as the board's own. A
  new cookie secret makes the app unreadable; Settings says to connect again, or, with a `gh`, offers to keep using that.
- **Tokens.** An installation token is asked for one repository at a time, and only for a repository one of the board's
  projects names, so a board can't reach another's. They are kept in memory and asked for again five minutes before their
  hour ends. Which installation has a repository is looked up live, so one removed on GitHub shows at once.
- **Settings lists each project's repository**: **Can merge**, **Read only** (the app wasn't granted contents and pull
  requests to write), **Not installed** with a link to install it, or the error. Each row is read from GitHub afresh,
  never from the remembered token or installation, since Settings is where the owner comes back to from installing the
  app or changing its grant; what it reads replaces what was remembered. Pull requests on a repository the app
  isn't installed on say so, and so do the results agents get. One that no project on the board has says which project to
  give it to and in which setting, or to add one (`projectWanting`).
- **An epic's integration branch** is made with the app too, from the default branch's newest commit, when the epic is
  switched to it ([Epics](epics.md#delivery)). The `contents` write it already has covers it. A refusal says why (not
  connected, not installed, an empty repository, a branch rule) and leaves the delivery as it was.
- **Who it is.** Merges, reviews and comments from the server show as `<slug>[bot]`. Whether the server may merge comes
  from what the app was granted on the repository, not from the account that read the pull request last (a held task's
  machine reads it with its own). The board's own comments are the app's, and also the owner's, since a machine's Sail and
  the owner's own hands post as them.

#### Merging on the server

The Merge button, `merge_task_pr` and the server's Sail merge with the login in use, a task that runs on a machine too: the
machine keeps no copy to finish ([tasks on a machine of Cortex](fleet.md#tasks-on-a-machine-of-cortex)), and once
nothing works on the task there Cortex has the machine clean its worktrees.

- **One merge per task at a time.** Each takes a claim on the task first (`services/mergeClaims.ts`, in memory), and a
  second is refused, naming the first. A hand-over is refused while a merge is claimed, when it starts and again when it is
  confirmed, and a machine refuses to give up a task its own Sail is merging. After a restart there is no claim, and
  GitHub's head check (`expectedHeadOid`) still merges a head once.
- **What else is at work** (`integrations/git/mergeBusy.ts`): a hand-over, a Sail run on any machine, or an agent at work on the task where its code is now, other than `merge_task_pr`'s caller (every id it passes as `self`). The Merge button waits for that answer,
  then warns and offers **Merge anyway**, since the owner may be merging from a phone because the machine is away;
  `merge_task_pr` refuses and says which.
- **Workflow files:** the app doesn't ask for the Workflows permission
  ([ADR 0034](../decisions/0034-cortex-reaches-github-through-its-own-app.md)), and a `gh` token may lack the `workflow`
  scope, so GitHub may refuse a pull request
  that changes `.github/workflows`; the merge then says so in plain words (`WORKFLOW_REFUSED`), and that one is merged
  on GitHub or from a machine.
- **A pull request found merged** when a merge fails is finished, not failed: the task moves to Done, and the result says
  it was merged already.
- **A pull request nobody holds that gets stuck** (a conflict, failing checks) has **Hand to <machine>** on its row in
  [Now](board-layout.md#now) (the first such one, `handOverLinkId`), for a
  machine that can take the project now. The server never hands it over by itself: it can merge, but not fix.

### How the backups are doing

`GET /api/backup` answers for both backups, for all boards at once, and Settings → Backups warns when there is neither
([the page](backup.md#the-page)).

- **The database in the bucket.** Litestream runs beside the server and has nothing to ask, so `databaseCopy.ts` compares the
  files it leaves: the newest change on the volume with the newest in the bucket, once a minute. A change that isn't there
  after a minute counts as stuck. Litestream's own error is in the server's log. The list of boards is checked the same way,
  and every board shows its trouble. A board without a copy that was seen there counts as `waiting`: its first is on its
  way, or the board can't be opened, so nobody looks.
- **The images in the bucket:** how many are copied, waiting, or without a file on the server, and the last error.
- **GitHub:** the last good run, since when it fails and why, and the boards that couldn't be read. They are kept in
  `server.sqlite`, so a restart doesn't forget them.

### Machines

Cortex never reaches out to a machine, which may be behind a home router, so a machine connects by itself: the owner clicks **Add machine** in the Fleet,
which gives them one line to paste on the machine. It [installs the runner and joins](fleet.md#one-line-that-installs-and-joins)
with the code in it, as this does where the runner is installed already:

```sh
aboard-server connect https://<address> <code>
```

It swaps the code for a `runner` [device](#devices) of its own ([how](fleet.md#joining-with-a-code)). From then on it is a machine of this board's [Fleet](fleet.md#a-machine-that-connects-by-itself),
which has how the connection works, what it may ask for and how it ends. The server never dials a machine or logs in to
one, and has no other way to add one. The
[Docker image](#the-image) needs nothing for it: the connection arrives at the address everything else does.

A task, an epic or a project can also be set to **Any machine**, and then the server picks a ready machine with room
as each task starts, preferring ones that are always on and less loaded, and sends the start with the pick
([Any machine](fleet.md#any-machine)). A list keeps the pick to some machines, or to any but some
([Several machines](fleet.md#several-machines)).

A machine that goes quiet for five minutes is [disconnected](fleet.md#disconnected-machines), and its tasks wait for the
owner, those it was picked for too. A deploy isn't that: the server starts counting again when it starts.

With several boards, one machine works for all of them over its one connection, with a store for each and shared limits ([a machine for several boards](fleet.md#a-machine-for-several-boards)).

### This computer's runner

A Cortex with `local` sign-in starts a runner inside its own process, so this computer runs tasks as any other machine
does ([ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)). Cortex never acts as
its own runner: what needs a computer is [still refused](#what-needs-a-runner) at the root, and goes to this machine.

- **It is a second server in the runner role** (`localRunner.ts`), with its own data dir, database and port, on
  loopback. Its home is the runner's own, `~/.<id>-runner` (`brandEnv("RUNNER_HOME")`), not a folder of Cortex's, so it
  stays with this computer when Cortex moves. It reads this computer's agent apps (`localHomes`), which Cortex doesn't.
- **Cortex joins it to itself.** Once Cortex listens, it makes a [join code](fleet.md#joining-with-a-code) in-process,
  trades it for a `runner` device, and writes the runner's connection file as `<id>-server connect` does. It goes to
  the address Cortex's guard answers: `http://127.0.0.1:<port>` with `local`, and with another sign-in its public one
  (`publicOrigin`, through the proxy in front of it), which a call to loopback wouldn't get past. The runner then connects [as any machine does](#machines) and shows in the Fleet under
  this computer's name. On the next start the file is kept, with its address put right if Cortex's port changed, so the
  machine and its device stay the same. A join that fails (Cortex not answering yet) stops the runner it started, so
  nothing listens for nobody, and starts it again to join after 5 seconds, twice as long each time up to 5 minutes;
  its status says why meanwhile.
- **It is a normal machine.** The owner chooses each project's folder on it ([fleet](fleet.md#projects-on-a-machine)), and
  it updates with the app it runs in, as its status says (`updatesWithApp`, from the config's `insideCortex`). It says
  `checkouts`, so the board never takes it for a board's own runner (`clonesProjects`), which clones its projects and
  shares that board's T3 Code; its T3 Code is connected from its settings like any machine's.
- **It steps aside.** While another runner already runs in its home, such as the computer's background service, Cortex
  starts none and logs which. Nor does it start one whose connection file names another server: the file is left
  alone, and Cortex's log says how to end it (`<id>-server connect stop`) to use it here. Why it isn't running is in
  the log only for now. The desktop app keeps one runner per computer anyway: with this computer's Cortex chosen it
  runs none of its own, and on a change of choice the runner stops working for the Cortex elsewhere the user left
  ([desktop](desktop.md#where-the-server-runs)). A runner home connected some other way (by hand, or by Use this computer
  before the first run) is still only logged.
- **It joins again when its credential stops working here.** Cortex checks the kept credential itself before the runner
  starts. Revoked, or Cortex's data started again (a file naming a board it doesn't have, at its own address), the
  file is dropped and the runner joins afresh, as nobody can run `connect` for a runner inside Cortex.
- **It is on with `local` and off otherwise.** `brandEnv("LOCAL_RUNNER")=on|off` switches it either way; a cloud host has
  no agents, folders or logins of the user's.

Agents on this computer reach Cortex's MCP over loopback with no token, by [local sign-in](#local-sign-in). An agent that
calls the runner instead reaches the same board: the runner asks Cortex over its connection for every call
([tools on a machine](fleet.md#tools-on-a-machine), ADR 0042), as every runner of a Cortex does. Those calls count as the
owner's, as a caller on this computer does ([machine trust](#machine-trust)), and the runner introduces itself as
`cortex`, the name agents register it under. The desktop app's **Copy MCP URL** copies the runner's address.

### Bringing boards here

A single board doesn't move between servers. The old board server's boards are
[brought in](board-moves.md#migrating-into-cortex) from its folder or a board file, and a board goes to another Cortex as
a [board file](board-moves.md#board-files). A project [moves to another board](project-moves.md) of this server; on
Cortex one moving to a board whose project has the same repository can only go into it, since Cortex keeps one project
per repository.

### Moving the server

The whole server [moves](server-moves.md) to a machine that has joined it or to an empty Cortex installed elsewhere,
from **Settings › Cortex › Move server**: every board, `server.sqlite` and every image as one copy, so devices and
machines come along and every machine is told the new address. The new host signs in otherwise than `local`; moving to
passkeys, it makes a one-time link that adds the owner's first passkey at its address. The old copy stays archived for a
week, with Move back on the new host. While it runs on the owner's computer, the row names the
machines that could run it instead, so that the boards don't stop when that computer sleeps.

### What needs a runner

Anything that uses the user's own computer answers `NEEDS_RUNNER` (HTTP 409), and the message names what was asked
for: "Starting an agent session needs a runner. …". REST and MCP give the same answer, because it comes from below both:

| Where                                                     | What it refuses                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Integrations (`CLOUD_STANDS` in `integrations/cortex.ts`) | Sessions but for a task's CLI session and one that plans several tasks, on a connected machine; terminals, a session's or a thread's live state, transcripts but of a session on a connected machine, and T3 Code (its projects, models and connection) but for a task's thread and one that plans several tasks, on a connected machine                                                                             |
| Services                                                  | Local review rounds of a task that runs on no machine ([on a machine](local-review.md#a-task-a-machine-holds) Cortex keeps them), attaching images by path (`update_step`), giving a project a folder of the server's own (`workspaceRoot`; a folder is a machine's, [below](#projects-by-machine-and-folder)), finding a project by a folder that names no machine |

Some of it is allowed in part (`PARTLY`). A task's CLI session starts, and opens again, on the machine that holds the
task or that it is set to run on ([Agent sessions](agent-sessions.md#started-by-a-cloud-board)). A task's T3 Code thread, also by a custom hand-off, starts on the connected machine
that holds the task or that it is set to run on, and is refused when there is none. A session or thread that
[plans several tasks](agent-handoff.md#plan-tasks-several-tasks-at-once) starts on the machine the owner picks. A session's resume command is given to
paste on the computer it ran on, though the session can't be opened from here. A link's state is refreshed for a pull
request or an issue, not for a session or a thread. [Orchestrate](#work-without-a-task) may message a task's thread on the
machine that holds the task, which no other agent may. A script's **Test** button runs on the machine the automation
would run on, and there is no test without one. The agent apps, their models, plan limits and MCP servers are the
connected machines', as they last said ([Fleet](fleet.md)).

`CLOUD_STANDS` lists every method of `Integrations`, so a new one doesn't compile until it says whether it works in the
cloud. Below it, `withoutComputer` replaces everything that starts a process for a project (agents, shells, scripts,
terminals, git) with the same refusal, so a path the table misses finds nothing to run. The backup alone keeps a git,
for its clone in the data dir.

What only changes the board or asks a git host keeps working: PR state and merging, GitHub issue and milestone
imports, recurring tasks, auto-archive, notifications and backups. Those reach GitHub with the server's
[login](#github): the app, which has to be connected and installed on the repository, or on the user's computer its `gh`.

Some things are quietly off rather than refused, since nobody asked for them: auto-review opens no round when a task
moves to Review, and results don't ask an agent to link its own session or to attach screenshots (the instructions
say to put them in the PR), and ask it to have the user choose an epic's delivery only once the server is signed in to GitHub, since
the integration branch is made with [that login](#github).

[Suggested changes](suggestions.md) to skills are accepted into the skills Cortex holds
([The board's skills](mcp.md#the-boards-skills)), which reach the machines at their next sync, as the prompts of custom
automations are stored on the board.

`get_task` lists a task's images by URL (`/api/attachments/<id>`) rather than by a path the agent can't open, and
`get_task_image` returns one ([attachments.md](attachments.md#how-it-works)).

### In the web app

Every page comes from a Cortex, so the web app has no role to tell apart:

- **Signed out:** a 401 sends the page to the sign-in screen, which brings it back to where it was
  (`lib/signIn.logic.ts`). The live updates of a revoked browser end at the server's next message, and the page then asks
  `/api/session` why. **Sign out** is at the foot of the sidebar, except with `local` sign-in.
- **A T3 Code thread** starts on the machine that holds the task ([hand-off](agent-handoff.md)), or on the one
  a task that hasn't started is set to run on. With neither, the hand-off menu's entry is off and says what is missing: a machine, the
  project's repository, or a choice under **Run on** (`cloudRunner.logic.ts`).
- **Custom hand-offs** are offered on a task whose machine can start their target, a T3 Code thread or a CLI session,
  with the dialog or without. Their settings show with no provider added, offer every target the board offers, and leave
  the model out, since there are no Models to pick from.
- **A CLI session** starts on the machine that holds the task, or the one it is set to run on, which starts it itself in
  a detached tmux session ([Agent sessions](agent-sessions.md#started-by-a-cloud-board)). The dialog fills its folder,
  branches and CLIs from that machine; an entry that machine can't start (no tmux, Windows, no CLI, a runner too old) is
  off and says why. Starting one approves the task, so only the owner's browser may. Opening it again attaches or
  resumes it there, and **Copy command** gives the `tmux attach` line. **Planning sessions** stay refused: no single
  machine has the project's tasks.
- **Use this computer** on the Cortex page, in the desktop app only, makes the computer the app runs on a machine of this
  board ([Desktop](desktop.md#use-this-computer)).
- **Reviews** shows only the local rounds a task already has, with no way to start another, beside Sail's of its pull requests.
- **An epic's delivery** offers **Integration branch** once GitHub is connected, and says to connect it until then
  (`/api/integrations/status`, which any device may read).
- **Run on** offers the project default, **No machine** (which holds even once the project has a default), Any machine
  and the machines. A task with no machine says **Choose a machine** on its card, one whose machine can't take it now
  **Waiting for <machine>**. The picker offers machines that are offline too, with each one's note and a dot: green
  ready, amber to set up or waiting, grey away. How many tasks a machine runs at once is set on the machine only
  ([Fleet](fleet.md#choosing-a-machine-on-cortex)).
- **Providers** (Settings → Providers) is a switch for each provider: which ones the machines use for the board's tasks. The
  board sends them the list with its other settings, and each machine keeps its own CLI paths and logins. With none on,
  no task starts and each says so ([Fleet](fleet.md#waiting-for-a-machine)).
- **Settings** replaces what sets up the user's computer (the terminal) with a note, shows a
  project's repository or its folder on a machine, and **Add machine** gives the line a machine
  installs the runner and joins with.
- **Add project** in the command palette lists its Sources, after T3 Code's: **New project** (a name), **Local
  folder**, **Git URL** (any repository address) and **GitHub repository** (`owner/repo`, saved as
  `github.com/owner/repo`). Nothing is cloned: the project is known by its address
  ([below](#projects-by-repository)). **Local folder** opens the folder browser, with a picker of the machine whose
  folders it lists ([below](#projects-by-machine-and-folder)), and only shows to a browser on the board's own computer:
  one let in by [`local` sign-in](#local-sign-in), or the desktop app once its computer is one of the board's machines
  (`useCanBrowseFolders`, `canBrowseFolders` in `addProject.logic.ts`). Typing a path (`~/`, `/`, `C:\`) at the
  palette's root opens the same browser, on the same terms; elsewhere a path is only text to search for.
- **Updates** on the Cortex page says whether a newer version is out, with the steps for how this Cortex is run
  ([New versions](#new-versions)). Cortex's row in the list of machines has a badge then.
- **Offline:** an open board that loses the server stays on screen, read-only, until it is back
  ([live sync](live-sync.md#offline)).

Some warnings that only show for a task moving between machines still say "this machine" for the server.

### Approval

Nothing starts on a task until the owner has approved it. The [Sail flag](sail.md#the-per-task-flag) isn't that: an
agent can set it. Why is in [ADR 0030](../decisions/0030-the-owner-approves-what-others-add.md). A board on a
computer has no gate: its tasks have no `gate` in the API, and nothing below applies. On a Cortex with
[`local` sign-in](#local-sign-in) every caller on its computer is the owner, so what an agent there makes or starts is
the owner's and needs no approval, whether it calls Cortex or [this computer's runner](#this-computers-runner), which
passes its calls on. What comes from other machines' credentials waits, unless the owner [trusts the
machine](#machine-trust).

**Where a task came from.** `tasks.origin_json` keeps who made it, from the credential of the request and never from the
actor's name, which anyone can type. `services/requester.ts` carries that beside the call (`asRequester`,
`currentRequester`): the guard's device for a request, and by name an automation, an import or a machine whose log is being read.
Work that a request leaves running stops counting as the owner's when the request is answered. `cameFrom: "email"` is the
one part the maker says for itself, and it only ever makes a task wait.

**Who approves.** `tasks.approval_json` keeps how, by which credential and when:

| `how`         | When                                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `own`         | The owner made the task, signed in, and not from an email; or an agent made it through this computer's runner, with `local` sign-in                                          |
| `start`       | The owner started it from the board: a T3 Code thread, a custom hand-off, or a hand-over to a machine (`POST /api/tasks/:id/hold`, or a pick under Run on for a started task on none). It stands if the start itself then fails |
| `sail`        | The owner turned Sail on for it on the board (`PATCH /api/tasks/:id` with `sail: true` and `approving`)                                                                      |
| `planned`     | The owner moved it to Planned on the board (`POST /api/tasks/:id/move` with `approving`)                                                                                     |
| `trusted`     | An agent on a [Trusted or Full trust](#machine-trust) machine made it; `trust` keeps the machine, its credential and the level                                               |
| `spoken`      | The connector called `approve_task`                                                                                                                                          |
| `passed_on`   | An agent on a machine the owner lets [pass on their yes](#a-yes-passed-on) called `approve_task`; `by` is the machine and `agent` the app's name for itself |
| `before_gate` | The task is older than the gate (migration 074)                                                                                                                              |
| `moved`       | The task was brought in from an old board's folder ([ADR 0045](../decisions/0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md))                           |

Choosing a machine before the task starts approves nothing, and neither does marking a plan step as started, as they start no agent. (The current
step in the panel's [Now](board-layout.md#now) has no Start button while a task needs approval, so it isn't taken for one.)

**A yes is for what was read.** `gate.version` names the task as it is: its text, its plan with the steps' notes, its project and
when it [checks with the user](task-lifecycle.md#check-with-me), then, after a dot, its machine. It is there only while there is something to approve. It comes back with the yes: as `approving` with
the board's starts, Sail-ons and moves to Planned, and as `version` in `approve_task`. If the task has changed since, a
start or `approve_task` is refused with `CONFLICT`. Once approved, that choice is no part of what cancels the approval (`contentOf`). A Sail-on or a move still happens, and the task keeps waiting: the
panel says the flag or the move didn't approve it (`approvals.ownerFlagged`). Each card of a bulk action or a drag sends
its own version (`sailUpdate`, `moveUpdate` in the web's `automation.logic.ts`). Only the owner's own browser approves
this way; an agent's flag or move approves nothing. Sail's health hint that flags several tasks at once sends no
version, as the owner didn't read each.
The launch dialog keeps the text's half from when it opened and takes the machine's from the task as it is
(`approvingFrom`), since it shows the machine and the owner can pick another there.

**What asks.** `approvals.start` stands before every start. From the owner it approves. Anyone else is refused with
`NEEDS_APPROVAL` (HTTP 409), except to hand an approved, unfinished task to the machine it is set to run on: a thread's first
message is written by whoever starts it, so only the owner starts one. Sail asks `isUnapproved(task)` first and leaves
the task alone, with no failed run: Start planned, task sessions, Review PRs, Fix PRs, the board's reviewer, and a custom
automation that runs an agent on the task, whose event waits for the approval. So does every merge the board makes without the
user's click, Sail's and `merge_task_pr` ([Sail's gate](sail.md)): an agent's change to an approved task could otherwise pick the
branch it merges into.

`isUnapproved` and the service don't look at the status, since anyone can finish a task or mark it manual. `gate.needed`
does: it is what the board and agents are shown, and a finished, archived or manual task asks for nothing. An epic has no
gate, and only the owner starts a thread on one.

**What takes it back.** An approval is stored with a fingerprint of what it was for: the title, the description, the
plan's context, phases and steps, the project, the machine, and the branch chosen for its work (its own target or its epic's
branch, and which of the two: Sail merges into an epic's unasked; a project's default target only the owner sets). Before every write commits, the fingerprint of each changed task is taken
again (`review` in `services/approvals.ts`), so no service has to remember to:

- In Backlog or Planned, a difference made by anyone but the owner cancels the approval, with an `approval_cancelled` Logbook entry. So
  does a plan written again in the same words. The owner's own edit keeps it, and so does one by the machine whose
  trust approved the task, while it still has that trust on the same credential.
- Progress, step notes and their images, task notes, labels, the tier and the flag aren't in the fingerprint.
- After that nothing cancels it. A started task that was changed is marked `drifted`, so moving it back to Planned
  doesn't pass off the new text as approved.
- Being In Progress isn't proof of a start, as any agent can move a task there. The approval is marked `begun` when an agent
  starts on a machine: it moves the task to In Progress or Review there, or a session or thread is linked to it there while
  it is in one. A link Sail makes doesn't count, as its reviewers get one too. A
  task rewritten before that shows as needing approval again, beside the approval it keeps, and no agent starts on it.
  Machines keep no copy, so "there" is a call the machine holding the task passes on for its agent;
  one from another machine or a credential of its own vouches for nothing.
  That includes one waiting on the machine it was handed to. Back in Backlog or Planned, a task hasn't begun.
- When the owner gives a project another default machine, what they approved for the old one counts for the new one,
  started and finished tasks included (`approveDefaultMachine`). A task on a machine is where it was sent, so another default
  changes nothing for it. Only the owner
  [reassigns](fleet.md#reassigning-a-task) it (`assertMayReassign`), which is then the machine they approved. The same
  goes for an epic's machine, for its tasks that follow it (`approveEpicMachine`).
- [Any machine](fleet.md#any-machine) is approved as a machine is: the machine the board then picks, or picks again after
  one dropped out, changes nothing that was approved. So is a [list of machines](fleet.md#several-machines), and another list is
  another place, which needs approving again.
- The place is the choice the task follows when it starts (`chosenRunOn`), so a machine that was removed doesn't count:
  a change of the epic's or project's choice the task then follows needs approving again. Removing the machine takes no
  approval back by itself (`approveThroughMachines`).

**On a machine.** A machine keeps no copy of a task ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)):
the task comes with the work Cortex sends, its approval with it, and a machine told the board has a gate checks it too
before its own Sail starts anything (`GATED_STATE` in `runner_state`). Whether an agent began is the call the machine
passes on for it, as above.

**A backup** holds both columns. Restored by anyone but the owner, or brought over from another board, no task keeps an
approval. A restore takes a whole dump from its caller, so its origin isn't believed either: a task this board has (the
trash included) keeps the one recorded here, and any other comes from whoever restored it (`broughtBy`), though one the
dump says came from an email still says so. A task with rows that belong to another is refused (`assertOwnRows`), on every board.

**On the board**, the task panel's [Now](board-layout.md#now) and its Sail section say "Needs approval", where the task came from and
the three ways to approve it. Once it is approved the Sail section's header says when, and how in its tooltip (`gate.logic.ts`). A waiting task that is flagged or in Planned says that
didn't approve it: someone else did it, or it changed since. One that is flagged and in Planned links to the window below. The board has a [Needs approval filter](saved-views.md#filters-are-url-params). There is no badge on the card and no
attention flag. Agents are told in `get_task` and the lists ([MCP](mcp.md#approval)).

**One yes for all that wait** ([ADR 0053](../decisions/0053-one-yes-starts-the-tasks-an-agent-flagged.md)). An agent's flag is
its request. Every task in Planned with Sail on that needs approval (`waitsToStart` in contracts; not archived, manual or an
epic, and one that changed after a yes included) is listed in **Start these tasks?** (`sail/StartTasksDialog.tsx`, rules in
`startTasks.logic.ts`). It opens from the one row at the top of the sidebar's Needs attention, from the `start_request`
[notification](notifications.md#what-produces-a-notification) and from the task's Sail section.

- Each row is ticked and shows the number, title, project, where it came from, its machine (each one, for a [list](fleet.md#several-machines)) and when it checks with the owner.
  The title opens the task; the window keeps what it showed, so opened again it still says what changed, and what came in meanwhile is unticked.
  So is one that was answered or left the list and was flagged again.
- **Start N tasks** sends each ticked task's `sail: true` with the version its row showed as it was ticked. The server answers with the
  task, and the window goes by its gate: "Approved 14 of 16", with the ones that changed or couldn't be saved still listed. One that left the list meanwhile
  (archived, deleted, answered elsewhere) is named too, also when no row remains.
- A task whose version changed, or that Sail may now merge or no longer may, is marked **Changed** and unticked. One that came in while the
  window was open is **New** and unticked. **Select all** leaves out the changed ones. One that started or left Planned goes.
- **Don't start these** turns Sail off for the ticked ones. Unticked ones stay for later.
- The bulk menu's **Turn Sail on** also takes flagged cards that need approval (`bulkSail`), each with its version.

The connector is an app the owner [connects by signing in](#connecting-an-app). A `connector` made with `POST /api/devices`
from the signed-in browser's console works the same way, over `/mcp` alone, with the same [10 minutes](#devices) to be used.

#### A yes passed on

The owner can say yes in a chat, and the agent they said it to records it with `approve_task`
([ADR 0056](../decisions/0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md)): the connector always, and an agent on a
machine where **Agents here can pass on your yes** is on. It is off on every machine until the owner switches it on in the machine's
settings (`PUT /api/fleet/:id/pass-on-yes`, owner-only under `OWNERS_WRITES`; each change is logged). Any machine can have it, this
computer's too, whatever its trust.

- **It is on the credential** (`devices.passes_on_yes`), as trust is, so joining again starts with it off. Cortex reads it at each call
  (`yesOf` in `services/approvals.ts`), never what the machine or the agent says.
- **The machine is told** with its other settings (`passesOnYes` in `PUT /fleet/settings`), only to list the tool
  ([MCP](mcp.md#approval)). A run Sail starts without a thread connects to `/mcp?run=1` (`forRun`) and isn't offered it. That is
  tidiness: an agent with a shell can call the endpoint without the mark. An app reads the tools as it connects, so a chat open from
  before the switch went on lacks the tool until it reconnects; the **Approval** line says so.
- **What it can't tell** is the owner's chat from a thread or session Sail started on the same machine, nor whether the owner said
  yes at all. The switch's hint says so.
- **Several at once.** `approveAll` takes up to `APPROVE_AT_ONCE_MAX` tasks, each with the version the agent read, and answers for each: one that
  changed is refused and the rest go through.
- **It is the go** for a Trusted machine's task too, which the agent may then move to Planned (`yesPassedOn`), and not before: this is the one
  task to approve first and move after. That holds for the connector as well.
- **Machines are sent it as `spoken`** (`asCarried`): a runner from before `passed_on` would refuse a task that has it, and with
  it every start, stop and hand-over of the task.
- **The owner hears of it**: the Logbook and the task panel name the agent and its machine, and each call that approved something sends one
  `yes_passed_on` [notification](notifications.md#what-produces-a-notification), which no switch turns off. The connector's sends none. It says how to stop the task where it is now (`howToStop`): Sail off only
  keeps it from starting. One that has started goes back to Backlog too, as Review PRs, Fix PRs and the merges go by its status and not by
  the flag, and its agent is stopped apart. One for several tasks opens a window that lists them all
  (`ApprovedTasksDialog`), each with that.
- **A change of settings** can be passed on too, with `--said-yes` on the command line ([a yes said in chat](cli.md#a-yes-said-in-chat)): for the
  commands an agent has to ask for that change how the board is set up, never for those that always wait. It sends the same notification, with the value before and after.
- **Switching it off** stops new ones only. What was approved stays, also when the credential is revoked or the trust lowered: it was
  the owner's yes.

#### Machine trust

Each machine has a trust level, kept on its device credential
(`devices.trust`) and never on its name ([ADR 0046](../decisions/0046-machine-trust-is-a-property-of-its-credential.md)).
The owner sets it under **Tasks its agents create** in the machine's settings on the Cortex page, whose choices are the
levels in words (Wait for me, Go to Backlog, Can start by themselves) (`PUT /api/fleet/:id/trust`, owner-only under
`OWNERS_WRITES`); each change is logged.

| Level | Its agents' tasks |
| ----- | ----------------- |
| Ask (the default) | Wait for the owner, as above |
| Trusted | Approved as they are made (`how: "trusted"`), and land in Backlog. The owner moves one to Planned, on the board (`tasks.move` refuses anyone else, unless a yes to it was [passed on](#a-yes-passed-on), by the connector or an agent they let): their move is the go, recorded as `how: "planned"` (or their start, as `start`, or Sail turned on for a task in Planned or past it, as `sail`). Until then the task shows as approved, but `awaitsGo` keeps its `gate.version` set, so `isUnapproved` holds and `assertApproved` refuses, whatever its status |
| Full trust | Approved as they are made, and land where they would. Sail starts one once it is flagged; nothing turns the flag on for them |
| This computer's (`self`) | With `local` sign-in, this computer's runner is the owner: its calls count as the owner's, and its level can't be set. Known by its credential, the one its `connection.json` names, together with its instance id (`ownRunner()`): the instance id alone is no secret. With any other sign-in it is a machine like the rest |

`services/machines/machineTrust.ts` reads the level for a machine (through its socket route's credential) and gives the
requester of a call the machine passes on (`machineTrust.requester`). Joining again makes a new credential, which starts
at Ask. Lowering the level, or revoking the credential, cancels the trust approvals of that machine's tasks that haven't
started (`approvals.trustWithdrawn`, an `approval_cancelled` entry with the reason `trust` or `revoked`), on every board,
whichever way the credential goes: revoked on the Sign-in & devices page, the machine removed from the Fleet, joined again or replaced
(the Fleet integration's `revoked`).
Raising it approves nothing already waiting. The sweep after a change of level (`approvals.recheckTrust`) compares each
trust approval with the lowest its credential has been since the approval: the level now, or a lowering the server's
database keeps (`trust_lowerings`), so it doesn't depend on the level before, and raising the level again before a
board is swept withdraws what the lowering did. Each board is swept on its own, an archived board as it is restored
(every board is swept as it opens), and setting the same level again finishes a sweep that failed. Revoking a credential
sweeps the same way: an archived board doesn't stop the others. A call let in before the change is held to the level
at its write.

### Sail

The server starts no agent and runs no command itself. `sail/placement.ts` sorts the automations in three:

- **Run here** (`runsWithoutComputer`): those that only change the board or ask a git host, such as Recurring tasks
  and Auto-archive.
- **Run on the machines** (`CLOUD_MACHINE_AUTOMATIONS`, and every custom automation). Start planned tasks, Review PRs, Fix
  PRs and Task sessions work over tasks: Cortex decides each run and sends it to the task's machine
  ([Fleet](fleet.md#sail-on-the-machine)). Start planned here only hands an [approved](#approval) task to the machine it is set to run on, or
  leaves it waiting ([Fleet](fleet.md#waiting-for-a-machine)). The rest is [work without a task](#work-without-a-task).
- Orchestrate runs on one machine, and sees other machines' work only once it is pushed: its run tool `machine_status(task)`
  has the server ask the task's machine what it has of the task's code (its branches, what isn't pushed, each branch's
  newest commit, uncommitted changes), carrying the task, since the machine keeps no copy
  ([Sail](sail.md#work-on-another-machine)). A fix goes through `start_task_session`, which runs on that machine.
- Merge ready PRs merges here, through the [app](#merging-on-the-server), a task that runs on a machine too. A task taken
  back by force from a machine that was away doesn't wait for that machine to let go: it holds no copy, and only a new Any
  machine pick keeps off it until it answers ([Fleet](fleet.md#taking-a-task-back)).
- Dream sends a run to each machine that ran an automation the user opted in, which reads only that
  machine's runs and sessions ([Suggestions](suggestions.md#dream)).

### Work without a task

Orchestrate's look over a project, a custom automation (on a schedule, or set off by a task) and the review of other people's pull
requests belong to no task, so no machine holds them. The server decides every run of them and sends it to one machine as a job
([ADR 0044](../decisions/0044-cortex-decides-every-run-of-work-without-a-task.md), amending
[0032](../decisions/0032-work-without-a-task-runs-on-the-projects-machine.md)). A machine's own Sail runs none of it:

| Work                                  | Runs on                                                           |
| ------------------------------------- | ----------------------------------------------------------------- |
| Orchestrate in a project              | The machine picked for it there, else the project's **Runs on**   |
| A custom automation on a schedule     | The machine picked for the automation, else the project's         |
| A custom automation set off by a task | The task's Run on, else the machine it ran on (unless the epic's or project's choice leaves that one out), else the epic's or project's |
| Other people's pull requests          | The project's                                                     |

Any of those choices can be **Any machine** or a [list of machines](fleet.md#several-machines), which its work keeps to: an
automation's own machine as much as a project's, an epic's or a task's. `services/machines/workPlaces.ts` says what was chosen; `fleet/cortex/workWait.ts`
(`workMachine`, `taskWorkMachine`) says where a run goes now. The only connected machine is every project's choice by itself
([Fleet](fleet.md#choosing-a-machine-on-cortex)); between several nothing picks one for the owner: without a choice nothing runs, no
run is recorded and the Automations page says **Choose a machine**. A project with neither a repository address nor
[a folder on a machine](#projects-by-machine-and-folder), such as General, has none to choose, as no machine can clone it; a
folder project's work, a task's included, goes to the folder's machine whichever machine was chosen, Any machine too. A list
of the automation's own that leaves that machine out is kept to, and so is the one a task or its epic brought along when it was
moved there: nothing runs there (`left-out`). For an automation's own, the Automations page and
the [request for a yes](#automations-agents-write) say why.

**Any machine picks per run**, as the run is recorded, with the [same pick](fleet.md#any-machine) as a task's (`pickForWork`,
`pickMachine`): a machine that can do project work there now, with room by its limit, not nearly full; then always on first, the most
free slots, the most spare processor and memory, the name. For an agent, a machine with as
many agents as its limit allows is passed over too. A command or a script takes no slot. The engine records a run before the
next candidate is placed, so the runs of one pass spread over the machines. There is no go-ahead: the server sends the job in the same
step as it picks. A task-triggered run of a task on Any machine with no machine yet picks one the same way.

**Schedules go by the board's clock** (Settings → Cortex → Time zone), whichever machine runs them. A slot is keyed by its instant
(`schedule:<project>:<ISO>`), and a slot at or before the slot of the last scheduled run of the automation in the project never runs
(`lastSlotRunAt` in `sail/custom.ts`), so a change of time zone, or a schedule a machine ran by itself before this version, never
repeats one. A check script runs on the machine its slot picks (`checkOn`), and each item it prints is a run that picks its own.
Orchestrate's slots go by the board's clock too.

**Waiting.** `workWait.ts` says why work doesn't run now: no machine, on Any machine none that can take it (the pick's reason), a
machine that ran it by itself hasn't let go yet, or the machine is offline, outdated, not set up or signed out. A command or script only
needs the machine to be there and set up. It is asked before a run is recorded, so waiting fails nothing. However many slots of a
schedule were missed, the latest runs once when a machine can take it, and Orchestrate looks once at the newest slot.

**No lists.** A machine's config carries no work without a task and no automation (`MachineSailConfig`: its `revision`, the engine
settings with the machine's limits laid in, the totals on a server with several boards, Pause and the approval gate), and a runner
starts no engine. `sail_work` is legacy ownership, apart from the machines picked now (`sail_machines`), and only drains: a machine
that ran some by itself before ADR 0044 keeps a row until a read of its log ends without error or more pages with the machine on the
current revision, and no taskless run of that work is still queued or running there (`workPlaces.release`, called by `sailSync.ts`).
Until then that work waits, so a slot never runs twice. Removing a machine frees what it had. Nothing writes a row any more.

**A run sent to a machine** (`fleet/cortex/remoteWork.ts`) is fixed to one machine as it is recorded (`sail_runs.sent_to_id`),
which the run's row on the Automations page names. An agent goes there as a job the machine builds itself from the run's id (`runnerWork.ts`),
behind the `projectWork` capability: a runner without it is asked to update. A shell command or script goes as a command with the
run's id. The machine's limit applies, and both servers find a run that outlived a restart of
either. It applies to the runs of a task on a machine too, which count toward it ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)).

**Orchestrate's tools** that read or change the board are called back through the runner's bridge
([Fleet](fleet.md#asking-the-board)). The machine sends the run's id, a tool and its arguments. `mcp/sentRunTools.ts` works out the rest
from the server's own record: the run has to be Orchestrate's, going, and on the machine asking, and its project is the only one it
reaches. Its GitHub tools use the machine's `gh` there. What it asks for on a task goes to the machine that holds it.

**On the Automations page**, `PlacesSection.tsx` lists the projects an automation is on in, with the machine (on Any machine, the one a run
would pick now), what it waits for and the next run in the board's time (`GET /api/sail/places`). Orchestrate's machine is picked there
per project (`PUT /api/sail/orchestrate/:id/machine`), a schedule's for the whole automation (`PUT /api/sail/custom/:id/machine`); both
take `any` and a [list](fleet.md#several-machines), which **Several machines…** in the menu there sets. The script **Test** button runs on the machine a run would go to now, for the signed-in owner only.

Limits:

- A run sent to a machine is always headless, and takes no pasted images along.
- Its token usage by model stays in the machine's own records. The run on the board has the cost.
- If the machine restarts after Orchestrate finished but before the server read the result, that look's handover is lost
  and the run counts as failed.

### Other people's pull requests

With **Other people's PRs** on in Review PRs, the server's own Review PRs finds the project's open pull requests with its
[GitHub login](#github), as it reads its tasks' pull requests, and decides what to review as Sail does anywhere
([Sail](sail.md#other-peoples-prs)). The reviewing agent runs on the machine the project's choice gives (on Any machine, the one picked
for the run), in a checkout of the pull request's branch, read-only, with that machine's GitHub login for its pull request tools. The
server posts what Sail decided, and does what needs the board: the row under **Needs you** for a pull request that is ready for
approval, and the manual task for one handed to the owner. Without a login that reaches the repository reading them fails, as any failed read
does: the run says why, once a day. Nothing reads them from a machine instead.

That is all Review PRs does on the server: a task's own pull request isn't reviewed from here, and nor are its reviews handed over
(`cloudPlacement` in `sail/placement.ts` keeps both off before anything else, though a hand-off starts no agent).

A `repo_pr` entry in a machine's [change log](fleet.md#the-change-log), from a machine that reviewed them by itself before ADR 0044, is
still kept by `services/repoPrReviews.ts`, with the machine.

### Automations agents write

On Cortex `draft_automation` has no import step: it saves the automation, switched **off**, and it runs nothing until the owner says yes. Preview isn't enough of a gate, since a check
script really runs in it.

- **A new one** is in the list, off, and under **Needs you** with who wrote it. Until it gets its first yes an agent may
  change it in place, and it keeps the projects it was asked for unless the correction names others. At most 20 (`AUTOMATION_DRAFTS_MAX`) wait at a time.
- **A change to any other** waits beside it, and the automation goes on as it was. Both kinds are in `sail_custom.proposal_json`.
- **The yes** is given on its review page, signed in, or by the connector's `approve_automation`
  ([MCP](mcp.md#automations-agents-write)), a tool no other credential is offered. It names `version`, a hash of all that was shown: the
  definition with its whole command, script or prompt, its settings, the projects and their machines, those on every other board it takes effect on too, and the epics where it is on only in those. If anything changed since, it is a
  `CONFLICT`. Who said yes, how and when is kept in `sail_custom.approval_json` and shown on the automation.
- **Where it goes on** is where it was asked for or, for one of the user's own, where it is in Preview: every project, or
  those projects and epics. In Preview in other boards' projects, the yes is given on each of those boards for its own.
- **One that was on before and is off now** isn't switched on by a yes, on its review page or spoken: nothing keeps where
  it last ran. The refusal (`SWITCHED_OFF`) says to switch it on in Settings → Automations, where its projects are
  picked. So is one that came in with a [board from another server](board-moves.md), which arrives switched off.
- **What couldn't work can't be switched on**: an empty tool slot, or a script that still reads
  [variables](sail.md#variables-before-they-were-inputs). Nor can one an update switched off (`offBecause`), until the user
  has saved it on its page or switched it on there: it would run with a value that may be wrong.
- **A skill it brings** waits with the proposal, shown in full on the review page (`get_automation` names it), and the
  yes keeps it in the board's skills ([MCP](mcp.md#the-boards-skills)), where every machine gets it. Since every later
  session on every machine reads it, only the owner's yes on that page, where its text is, takes it: `approve_automation`
  refuses one that brings a skill (`NEEDS_APPROVAL`), and `get_automation` tells the connector to send the user there.

`services/automationRequests.ts` is the whole of it. The rest of `/api/sail` stays the owner's: any other credential gets a 403, and
no tool switches an automation off. An automation that starts an agent on a task still waits for the
[task's approval](#approval).

### Time zone

A cloud host's clock is usually UTC, so a board here has a time zone of its own (`AppSettings.timeZone`, Settings → Cortex → Time zone). It covers everything the server does by a local time: automations' schedules, recurring tasks and where a day starts in Stats.

- **The whole process switches** (`applyTimeZone` in `services/timeZone.ts` sets `process.env.TZ`): at the start, before
  anything reads a local time, and as a change is saved. Every `Date` then follows, so no code passes a zone along.
  SQLite's `'localtime'` does **not** follow, so don't use it. Unset, the host's clock stays.
- **Names only**, such as `Europe/London` (`TimeZone` in contracts). Node takes a wrong `TZ` for UTC without a word, so
  nothing else may be stored. One zone can have two names (`Asia/Calcutta`, `Asia/Kolkata`): compare them with
  `sameTimeZone`.
- **Filled in once, from the first browser** that opens the board signed in while it is empty
  (`POST /api/settings/time-zone`, `useFillTimeZone`). The server only takes it while the setting is empty, so two
  browsers can't overwrite each other, and only the browser that filled it in shows the notice.
- **It doesn't follow a traveller.** Only the setting's own row says that the browser is elsewhere, with **Use it**.
- **After a change, schedules carry on from that moment.** Nothing repeats and nothing is caught up. `recurring.clockMoved`
  moves each rule's cursor to now on the new clock, backwards too, except past a slot that was already handled. Another name for the same zone restarts
  nothing.
- **Times show in the board's zone** wherever the browser is, and the zone is named only when the browser is in another
  one (`useBoardClock`, `lib/boardClock.logic.ts`). A change reaches every open window as `time_zone.changed`. When something happened (a run, a logbook entry) stays in the
  browser's own time.
- It isn't in [backup files](backup.md), and machines aren't sent it. A board restored from its bucket keeps it.

### New versions

Cortex says on its own page of Settings when a newer version of it is out. Where it runs as a background service, or from
the image with a volume, it can [update itself](#cortex-updating-itself) at the press of a button; elsewhere it gives the steps.
It never installs one unasked.

- **One check for the whole server** (`integrations/updateCheck.ts`, made in `boards/host.ts`): five minutes after the
  start, then once a day. GitHub's list of releases is kept, trimmed, in `cortex-releases.json` in the data dir, so a restart
  asks nothing. Opening a page causes no request. Switching the setting on checks at once when the
  list is a day old, and **Check now** however old it is, but at most once a minute, as GitHub answers an address 60 times an
  hour. A failure keeps the last list and is logged once. The timer looks each hour, and asks when the list is a day old, or each time
  while the newest release for this Cortex isn't ready (or the newest with pre-releases, once an app with Insiders on has read the answer since the start): a daily check that failed is tried again within the hour, but a failed **Check now** changes nothing about when the next daily one is due.
  The owner can press it again after a minute.
  The page then says that GitHub hasn't answered, instead of **Up to date**, once the last answer is two days old.
- **The request says nothing about the user:** no token, version, id or address, and a User-Agent that is the same from every
  Cortex. `updateCheck.test.ts` compares the whole request.
- **Never asked** by a runner, the sandbox, a build from source (which has no version to compare), a Cortex the desktop app runs, or
  with `AppSettings.checkForUpdates` (**Check for new versions**, on by default, one for every board, and
  read-only on an archived one as the other [shared settings](boards.md) are) off.
- **What is offered** (`newestServerRelease` in contracts) is worked out at each read: the newest release above the running
  version that lists `SHA256SUMS-server.txt`, which [the release workflow](releases.md#the-servers-checksums-last) uploads once
  the server's other files and the image are there. Pre-releases
  count only when the running version is one, or when the page asking is in a desktop app with Insiders on (`?insiders=1`).
- **One that isn't ready** (`upcomingServerRelease`), as it doesn't list that file yet, is in the answer as `upcoming` when it is
  newer than what is offered. The page and `cortex version` say that it is out but its files aren't all there yet, after what is
  offered or instead of **Up to date**. The page leaves it out once the last answer is two days old. Nothing says when they will be: an image that failed to build needs its job run again.
- **`GET /api/cortex-update`** answers with that, and with how far an update is and how the last one ended, only for the owner
  at a device that can manage Cortex.
- **`POST /api/cortex-update/check`** is **Check now**: it asks GitHub first and answers the same, for the same devices. When GitHub
  doesn't answer it is a 409, which the page shows under the row, and the last answer stays. The button isn't there while the
  setting is off, during an update, or for a Cortex the desktop app runs.
- **Beside the steps** the page says to make a backup first, that there is no way back to an older version, and that connected
  machines [follow by themselves](fleet.md#updates).
- **The image's version** (`image` in the answer) isn't always the one that runs, since an update runs from the volume. The page shows
  both when they differ, and the steps to change the image stay there, closed, under **Update the image instead**.

Whatever starts the server says how it is run, in `brandEnv("RUN_BY")` (`config.startedBy`):

| How it is run | Who says so | What the page shows |
| --- | --- | --- |
| `service` | The background service, in its own config | **Update now**, when the install script put it there. Else (a package, say) the new version's `install-runner.sh` line, with the variables the service was installed with (`osService/keptEnv.ts`), which restarts Cortex |
| `docker` | The image | **Update now**, with a volume that has room. The steps otherwise, or beside it: `docker compose pull && docker compose up -d`, after changing a tag that names a version |
| `railway` | The image, on Railway | The same **Update now**. Its steps: redeploy, or change the image's tag, with a link to the service (`brandEnv("HOST_PAGE")`, which `hosting.ts` makes from the ids Railway gives), and where to turn on Railway's own automatic updates. No Railway token is kept |
| `desktop` | The desktop app | The app's own check and button in the app on that computer, with the release notes and the backup reminder once there is an update to install; "Updates with the desktop app" in a browser |
| `source` | Nobody: the version is `0.0.0` | No section |
| `other` | Nobody | The release page |

`latest` is never a pre-release, so for one the steps say to write its version as the image's tag.
In the sandbox, `PUT /api/demo/cortex-update` shows each of these, and every stage and end of an update
(`dev/cortexUpdateDemo.ts`).

### Cortex updating itself

[ADR 0057](../decisions/0057-cortex-updates-itself-and-comes-back-by-itself.md) has the order, what brings the old version
back and why. In short: download and check, wait for the runs on this computer, stop Cortex, copy all data, switch the
release, restart, and decide. If the new version doesn't start, or a board that opened before doesn't open in it, the old
release and the copy come back by themselves.

**Who can.** `updatesItself` in the answer: a Cortex the service runs, from the folder the install script made (`installRoot` in
`releaseInstall.ts`), and one the image runs with a volume at its data dir ([below](#an-update-of-the-image)). `POST /api/cortex-update {"version": "1.4.2"}` starts it, only for a version that is offered now, and
`DELETE` cancels it until Cortex stops. Both need a device that can manage Cortex, and agents have no way in. It is refused,
saying why, without the disk space, while the server moves or boards are brought in, or while another update runs. A runner in
a process of its own on this computer's runner folder ends it before Cortex stops, naming its address if it answers.

**The two halves.** Cortex does the download and the wait (`updates/updater.ts`), in memory only, so a restart then ends the
update with nothing changed. The [service](fleet.md#the-service) does the rest (`updates/service.ts`, called by
`osService/supervisor.ts`), as Cortex is stopped by then. In the image, its entry point does (`updates/image.ts`). The steps are the
same code for both (`updates/steps.ts`). What it writes down is in the install's folder:

| In `<install>/update/` | What it is |
| --- | --- |
| `mark.json` | How far the update is (`asked`, in the image only, then `copying`, `trying`, `back`), the two releases, the data folders, the boards that have to open, and why it goes back |
| `trial` | The same in plain lines for the launcher, which adds one at each start of the new release |
| `outcome.json` | How the last one ended, for the page, the notification and `service status` |
| `wants-port` | Empty, in the image only: the new version is ready to listen, so the entry point lets go of [the port](#an-update-of-the-image) |

**While it waits** this computer takes no new work: Sail and jobs see the machine as [waiting](fleet.md#waiting-for-a-machine)
(`updating`), and reviews, threads and sessions the user starts there are refused with the reason. So is a
[job without a task](fleet.md#jobs-without-a-task) (a fix, Ask, a clone), in `taskless` (`remoteWork.ts`), unless its operation says
`whileUpdating`: a short look that changes nothing there. So **Sync now** and **Connect** are refused, and what Cortex would send by
itself (skills, the board's entry in an agent app) goes once the update is cancelled, or when the machine connects to the new
version (`holdForUpdate` in `boards/boardMachines.ts`). A project's checks wait for their next turn. A run that is going may
finish, its follow-up commands included. What Cortex's own Sail does without an agent (merges, archiving, handing over reviews) waits
too, for a task of any machine (`selfHeld` in `sail/placement.ts`). Other machines go on, and still get new tasks.

**The trial** ends in `ServiceParts.started`, which `startServer` waits for once all of Cortex has started: until then every
call is answered 503, so nothing is taken that a way back would lose.

**The copy** is `update-copy/` in each data folder ([what it is good for](backup.md#the-copy-an-update-makes)).

**On the page** (`CortexUpdateSection.tsx`) the progress is read every 1.5 seconds. Cortex is away while it copies and
restarts: the page says so and goes on by itself. A page loaded from the old version offers **Reload** afterwards. An
update that failed is said there with its reason, and in a `cortex_update` notification on the default board.

**Another server took the data meanwhile**: every server holds its data folder while it runs (`in-use.lock`, `dataFolder.ts`), and
one that takes up a folder with a copy in it leaves `update-copy/taken-up.json`, which outlasts it
([why](../decisions/0057-cortex-updates-itself-and-comes-back-by-itself.md#whose-data-it-is)). If Cortex's folder was taken up (the
desktop app, opened while the service restarted), the update ends there and the copy stays where it is. If only the runner's was,
Cortex goes back and leaves that folder as it is, its copy in it, and `why` on the page says so. A runner folder that a newer version
has changed isn't opened by the old Cortex: the machine's page says why its runner didn't start.

#### An update of the image

[ADR 0060](../decisions/0060-the-image-starts-a-release-from-its-volume.md) has what runs when, and why no key of the host is needed.
The container can't replace its image, so Cortex downloads the headless server's release onto the volume and the image's entry point
starts it from there, on the image's Node.

- **Where.** `<data dir>/install/`, laid out as a service's install: `releases/`, `current` and `update/`. With no `current`, the
  image's own server runs. A release is there without its own Node (`onImage` in `releaseInstall.ts`), which leaves some 25 MB of it.
  What is left is the same for every computer, so the image takes the `linux-x64` one on arm64 too, and a volume can move between them.
- **A volume** is a mount on a disk. One in memory (`tmpfs`, `ramfs`) is empty after the restart an update takes, so it counts as none.
- **Which one runs** (`choose` and `pick`): the newer of the image's and the volume's. Setting a newer tag removes the release. A tag
  too old for the release that ran last stops the start and names the version to set. One too old for the data, with no release for it,
  stops it too, and can only say to set the version that used it or a newer one.
- **The restart.** Cortex writes `asked` and ends with code 75, or Litestream above it with 1. Both are failures, so Compose's `unless-stopped`,
  `always` and `on-failure` and Railway's restarts start the container again. Where nothing does, the next start by hand goes on.
- **On trial** the entry point stays above Litestream or the server (`apps/cortex/src/trials.ts`), ends a version that hasn't decided
  after 15 minutes, and starts the next try itself, once the one before has let go of the data. Three starts, then the way back, as
  in the service. A start that can't be counted, on a full disk say, isn't made: the way back comes at once, as it needs no room.
- **A host's health check** of `/api/health` is answered by the entry point from the restart until the new version listens, between
  tries and on the way back (`answering.ts`), so a host that ends what doesn't answer, as Railway does after three misses, can't end
  an update for being slow. It does so in a thread of its own (`answer.ts`), as copying keeps the first one busy. The body is
  `UpdatingHealth`, which `Health` refuses, so nothing takes it for a server. Everything else gets a 503 `UNAVAILABLE`.
  `update/wants-port` hands the port over: the new version writes it right before it listens (`portComesFree` in `ServiceParts`) and
  tries for up to 30 seconds while the port is in use. Each start that is counted removes it first. The time limit holds as before.
  A first start after setting a newer tag has no such answer: for that deployment Railway waits `healthcheckTimeout`.
- **`current` says which way it goes.** It points at the new version for as long as that may run. An update on trial whose `current`
  points elsewhere only goes back (`settle`), as some of the data may be the old version's already.
- **Between tries nothing reads the data.** With a bucket an ordinary start reads the list of boards to bring back what the volume
  hasn't got. One on trial doesn't: a list that the last try spoiled would end the start before it is counted, for ever.
- **A runner inside it** (`brandEnv("LOCAL_RUNNER")=on`) is held and waited for as in the service, and isn't in the copy: it opens its folder
  only once the trial has ended well, so there is nothing of it to put back.
- **The way back and the bucket.** The copy goes in before Litestream starts, and what Litestream kept beside each database goes, so it
  sends a new whole copy. A restore from the bucket then has the old version's data.
- **What a release needs.** `IMAGE_LEVEL` (`updates/imageLevel.ts`) is a number the image and each release carry. Raise it in the change that
  makes the server need something new of the image: a newer Node or Litestream, a variable the entry point sets, another place
  for a database, or a list of boards that `boardsOnDisk` of the images before can't read. A release above the image's number isn't switched to: the page says **needs a new image** and shows the steps.
- **Root.** The entry point starts as root and runs or loads nothing from the volume until it is `node`.
- **By hand in the container**, `sign-in` runs the server that is on the volume when that is the newer one, and refuses during an update.

The entry point tells the server about itself in `brandEnv("IMAGE_VERSION")`, `IMAGE_LEVEL` and `IMAGE_VOLUME` (`config.image`). An
entry point and a release of different versions read each other's `mark.json`, `trial` and `wants-port`, so those are only added to.

### After a restart

What a runner did while the server was down is unknown, so nothing about runners is counted from before the start. The
waits (whether held tasks can be judged yet, a start nobody answered, a silent job, the next try of a route) are in
memory and begin when the process does ([Fleet](fleet.md#after-a-restart)).

### Projects by repository

A project has a `repository`: the address of its git repository, `github.com/owner/repo`, beside its folder. Any form
of a git remote, the repository's web page or the address itself gives the same one, in lower case
(`repositoryAddressOf` in contracts). A path isn't one, and is refused.

The REST project routes take and return it, and the MCP tools take it as `repository` (and `moveToRepository` in
`update_task`). It is the key: a second project of one repository is a `CONFLICT`, and an archived one comes back
instead. How a call finds its project:

| Argument                                    |                                                                                                                                                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projectId`                                 | Wins                                                                                                                                                                                   |
| `workspacePath`                             | From a machine's server, the folder project on that machine that holds the path, when the repository matches none. Sent straight here, alone it is `NEEDS_RUNNER`, saying what to pass |
| `repository`                                | Finds the project                                                                                                                                                                      |
| Neither matches, on a write that may create | A project named after the repository, else from a machine's server the folder on that machine                                                                                          |

A project with no repository is [a folder on a machine](#projects-by-machine-and-folder). One with no key at all, such
as General, works too.

`pnpm backup import` refuses a board whose projects have folders or share a repository
(`assertCloudDump`): they would come back in lanes no agent could name. Restoring in Settings
[converts one](backup.md#a-board-from-before-cortex).

`pnpm backup restore-task` refuses while a Cortex runs on the data dir: stop Cortex first, or restore the task from
**Settings → Backups → Restore…**. No route takes a dump file: it would let a non-owner credential name a path on the
host.

The web app shows it in the project's settings, where it can be changed.

### Projects by machine and folder

Board task: #396 ([ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md#projects-without-a-repository-stay)).

A project with no repository, a plain folder or a git repository with no `origin`, is kept in Cortex too
([a folder that has one](#adding-a-folder) is its repository's project), keyed by the
machine it is on and the folder there: `Project.onMachine` (`{machineId, folder}`), in `projects.machine_id`,
`machine_folder` and `machine_folder_key` (migration `085`). The folder has a column of its own, not `workspace_root`,
which stays null in Cortex, as code reads it as a folder on this computer. One machine has one project for a folder:
a unique index on the machine and the folder's key (`normalizeWorkspaceKey`). An archived project there is brought back
by that key only when its machine names the same folder (`sameFolderOn`): on Windows whatever the case and slashes,
elsewhere as written but for doubled and trailing slashes, so `repo\inside` beside an archived `repo/inside` off Windows is refused.
A machine that was removed can't say what it runs, so its archived projects come back only for the folder as written. An
agent's call from a folder brings an archived project back only when its machine reads the folder as inside the
project's (`insideFolderOn`); otherwise the folder gets its own project, or is refused as a lookalike. A call that names
a repository too, and the remote it notices, go to the folder's project only by the same rule (`ownFolderOn`). A folder
an agent names is taken exactly as named: a space or line break ending it is part of it off Windows (`/srv/repo ` is not
`/srv/repo`), the project holding it is chosen by its machine's reading of folders rather than the trimmed key, and a
folder that isn't a full path or has a `.` or `..` in it is refused (a runner names a plain folder by where `..` leads).
A project has a repository or a folder on a machine, never both; General has neither. The key is also the project's row on that machine in the board's map of
folders (`project_folders`, [Projects on a machine](fleet.md#projects-on-a-machine)), kept in step whenever it changes,
so its Folder row and placement read it as they read any project's folder there.

- **Naming it.** Only a call an agent's machine [passes on](fleet.md) names it by `workspacePath`. Its runner sends the
  folder: a linked worktree's main checkout, a repository's root, or the folder itself (`passEveryCallOn.projectOf`),
  and with the repository too when there is one. The machine is the one the call came from (`tc.passedOn.machineId`,
  from the runner's credential), never one the call names, so an agent can't name another machine's folder. Cortex
  finds the deepest folder project on that machine that holds the path, and a write that may create makes one for the
  exact folder, named after it. A `workspacePath` sent straight to Cortex is still `NEEDS_RUNNER`; `projectId` names
  it anywhere.
- **Its work runs on its machine only.** Its **Runs on** is that machine and can't be changed (`folderOnMachine`), a task
  can't be set to another or to Any machine (`machineChoice`), and `machineWait` says every other machine
  `not-set-up` ("… is a folder on another machine") while its own needs no folder chosen. Work without a task goes to
  that machine whichever one was picked, or waits when the automation's own list leaves it out (`workPlaces.placeOf`). The folder is sent only to that machine (`folderFor`), which
  adopts it as its project there (`workingCopies.folderProject`) rather than cloning: a project of its own at exactly
  that folder, even inside another project's folder (`/notes/drafts` beside `/notes`). The folder is kept as Cortex
  spells it and known by one key (`folderKey`: the real path the file system gives the spelling as typed, so `..` after
  a link goes where the link leads; on Windows also lowercased with its slashes one way, and elsewhere used as it
  is, since a backslash or space is part of a name there). Judging it, finding its project, checking
  who owns it and the one-run lock below all use that key, so a link to it, `..` after one, a trailing slash or another
  case names the same folder: one of the board's projects can't take another's folder by any of them, even by a link
  it already had that has since been pointed at the other's folder, and an agent's project there is adopted whatever
  the spelling. The project it ends up with, made or brought back from the archive, must have that key and no other
  owner, or it is refused and nothing is brought back (another project's folder is refused as that, a lookalike as one
  that can't be told apart): the runner's projects table keys folders more loosely (`a\b` as `a/b` off Windows). Each job Cortex sends there
  adopts the folder as it starts, so a run after the folder or machine is changed works in the new one, with no task
  handed over first, and it refuses work while the folder is gone. In a folder inside no git repository (`isPlainFolder`, which asks git, `git rev-parse --show-toplevel` from the
  folder, so a project at
  `<repo>/apps/web` still gets worktrees) there is no worktree to make: a session asked
  for a new worktree works in the folder itself, and so does a task's headless Sail run, which records no worktree, so
  cleanup never removes the folder (`startHeadless`). One such run works in a folder at a time, by its key across every board on the machine. Where the folder's
  spelling leads is read once per run, and that is what is judged a repository or not (git reads every
  folder by where it leads, so a link into a checkout, or `..` after one, gets a worktree; `GIT_CEILING_DIRECTORIES`
  counts as git counts it, and a folder git can't answer for, such as a `.git` file whose gitdir is gone, is not taken
  for a plain one; on a machine with no git installed, a folder is plain when no folder from it up holds a `.git`), locked and worked in; a link
  pointed elsewhere meanwhile changes nothing. The board's spelling is only shown; the next is skipped with the reason and starts on a later pass (`MachineWaitError`, which a machine's job carries back to Cortex). In a git repository with no `origin` the run gets a worktree as usual, from `main`, `master` or else the branch the folder is on, and is told to commit on its branch, since there is nothing to push. Auto runs it headless rather than in T3 Code, which always makes a
  worktree; an automation that runs only in T3 Code says why it can't. Making such a project of a folder through REST
  (`POST /api/projects` with `onMachine`) is the owner's at a browser; an agent names its folder through its machine.
- **A removed machine** leaves its projects, with nothing running for them: Sail says `MACHINE_REMOVED`, and the
  project's settings show **Machine removed**.
- **Settings › Projects › Folder** shows the machine and the folder, and **Change** points the project at a
  folder on that machine or another: a machine first (`MachinePicker`), then the folder, typed or found with
  **Browse…**, which lists that machine's folders (`fs.browse`). A project with neither key, as a move can leave one,
  gets **Choose**. The palette's folder mode (Add project's **Local folder**, or typing a path) picks the machine the
  same way, says which repository the folder is a checkout of, and [adds it](#adding-a-folder); it is offered only to a browser on the board's own computer
  ([In the web app](#in-the-web-app)). **Run on**
  shows its machine only, others disabled with the reason.
- **Giving it a repository** in the Repository row keys it by the repository from then on (`folderProjects.update`). Its
  folder becomes the project's checkout on that machine first, and while the machine runs something there the change is
  refused with that reason and the project stays the folder's. When the folder can't be the checkout, or the machine can't be
  asked, the project is keyed all the same and the answer's `note` (`UpdatedProject`), shown as a toast, says why it has no
  folder there: it is then set up as any other.
  Until then a folder that gains an `origin` still files into its project: when no project has that repository, the
  exact folder on the calling machine is tried before a new project is made. Merging into a project that has the
  repository already is a [project move](project-moves.md).
- **A folder that gains an `origin`** is noticed, and its project is [keyed by it](#adding-a-folder).
- **A board brought into Cortex** keeps each such project as its folder on the computer's machine
  ([Folders](board-moves.md#folders)).

### Adding a folder

[ADR 0049](../decisions/0049-a-local-cortex-uses-this-computers-gh.md#a-folder-with-an-origin-is-keyed-by-its-repository).
A folder whose `origin` names a repository, on any host, is that repository's project, with the folder as its checkout on
the machine. Only the top of a main checkout counts, one made with `--separate-git-dir` too: a subfolder, a linked
worktree, a submodule and a folder with no such `origin` are [projects of the folder](#projects-by-machine-and-folder).
The `origin` is read as git reads it (`originAddressOf` in
contracts): `mirror.example/team/app.git`, with no scheme and no `host:`, is a path on disk, though typed as a project's
repository it is an address. `forge:team/app.git`, with no user and no dot in its host, is `forge/team/app`. Of
several URLs the first counts, the one git fetches from (`configuredOrigin` in `fleet/shared/repositoryOf.ts`).

**A new one** (`POST /api/projects` with `onMachine`, `folderProjects.add` in `fleet/cortex/folderProjects.ts`). Cortex
asks the machine for the folder's repository (`fs.browse`, whose answer has it, read with `git config`) and whether the
folder can be its checkout, as for [any checkout](fleet.md#projects-on-a-machine). The answer is the project with an
`outcome` and a `note` for the user (`AddedProject`):

| The repository                                     | What happens                                                                                             | `outcome`  |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------- |
| Has no project on this board                       | One is made, with the folder as its checkout and **Runs on** set to the machine                          | `added`    |
| Has one                                            | The palette opens it. The folder becomes its checkout there unless it has one; `note` says which it kept | `existing` |
| Has an archived one                                | It comes back, and the folder is set the same way                                                        | `restored` |
| Can't be read, or the folder can't be its checkout | A project of the folder (an older machine, or one that went offline)                                     | `added`    |
| Is new here, on a host that may be an SSH alias    | A project of the folder, whose settings offer the address                                                | `added`    |

**A host that may be an SSH alias** (`mayBeHostAlias` in contracts) has no dot or an ending no domain has, as in
`git@github-work:acme/app` or `git@github.com-work:acme/app`. Only the computer whose `~/.ssh/config` has it can use it:
pull requests on github.com wouldn't match the project, and no other machine could clone it. A host on the user's own
network can look the same, so the board asks rather than keys. It doesn't look the alias up, so one with a domain's form
(`github.work`) is taken as a host.

- **To use the real repository**, the folder's `origin` has to name it (`git@github.com:acme/app.git`, with
  `core.sshCommand` in that checkout to choose the key). The project is then keyed by it as below. Typing the real address
  in the Repository row instead keys the project but loses the folder, as the machine compares the two by name and takes it
  for another repository's clone.
- **An agent's call that names such an address** still makes or finds the project of that address, as for any
  `repository`: its folder has no project yet that the board could ask about, and one project for each machine's folder
  would split a team whose host only has a short name.

A folder that already has a project of its own stays with it, and that project is keyed as below.

**An existing folder project** is keyed once its folder's `origin` is noticed, without asking:

- **Noticing.** The address is kept on the project (`noticeRemote` in `services/projects.ts`; `Project.onMachine.remote`,
  `projects.machine_folder_remote`, migration `086`). Two things tell of it. At each check of the machine (every half
  minute) Cortex asks it which of the folder projects' folders there have a repository
  (`POST /fleet/folders/remotes`, capability `folderRemotes`), those it never ran anything for too. A folder that has none
  any more loses the address noticed before; one the machine can't look at now keeps it. And a call it passes on
  says which remote it read from the folder's `origin` (`origins` on `CallToolParams`, by folder, beside the arguments: a
  `repository` the agent named from a folder with no remote is another project's, not the folder's), when that is exactly a
  folder project's folder there, also when the repository already matched another project. A machine that has run one of
  the project's tasks names it by id, and then sends the folder beside the id whenever the folder has a remote. Nothing is
  noticed while the project is being moved, nor on a board that can't be changed (archived, moved away), which still
  answers the call. Changing the folder or machine clears the address.
- **Keying** (`keyNoticed`). The machine records the folder as the repository's checkout first, then the project takes the
  repository as its key, unless another project has got it meanwhile, on this board or another. Its id, tasks, numbers and
  **Runs on** stay, and the server's log says which project was keyed. No checklist is proposed for it, as that is an agent's
  run. It is looked at when a project, task, run or machine changes, and every five minutes.
- **It waits** while an agent or a Sail run works on the project, and while the machine is away. A folder the machine
  refuses as a checkout is asked about again after ten minutes, and stays a folder project meanwhile.
- **It isn't done** when another project has the repository, on this board (archived ones too) or another of the server: two
  projects can't be merged unasked. Nor when its host may be an SSH alias: the notice offers it instead.

Until it is keyed, the project's lane header shows a **Git remote** badge that opens its settings at the Folder row, where a
notice says what happens (`remoteNotice` in `folderRemote.logic.ts`):

- no project has the repository: that the board keys the project by itself, with **Do it now**, which sets it as in the
  Repository row, without waiting for an agent at work there;
- the same, but its host may be an SSH alias: that the project stays the folder's, with **Use this address** to key it
  all the same;
- a project on this board has it, archived ones too: the notice names it and offers nothing, as one board can't merge two
  projects;
- a project on another board of this server has it (`GET /api/project-moves/repository?address=`, owner-only):
  **Move to <board>** opens the project move with that board chosen. On Cortex a move counts the noticed remote as the
  project's repository (`sameProject` in `projectMoves/plan.ts`), so its tasks must go into that project.

## Decisions

- **The server writes the sign-in screen, not the web app.** The guard then has no list of files a stranger may load,
  and the screen works when the web app doesn't.
- **What can't work says why, and stays where it was.** A missing menu entry reads as a bug to someone who knows the
  board from their computer. Only settings with nothing to act on are gone.
- **`NEEDS_RUNNER` is a 409, not a 501.** A proxy or browser may cache a 501, and what is refused today works once a
  runner can do it.
- **The address column isn't unique.** A runner's database, from the same migrations, keys its projects by folder, so
  two folders there may share a repository. Cortex's rule is in `services/projects.ts`.
- **A workspace path isn't turned into a repository.** The server can't read the folder, and the agent can: one
  command gives it the address.
- **A folder project's machine is the caller's, not an argument.** The runner's credential says which machine a passed-on
  call came from; a machine id in the call could name a folder on someone else's machine.
- **Its folder isn't `workspace_root`.** Everything that reads `workspaceRoot` takes it for a folder on the server's own
  computer, and in Cortex none is.

- **An unreadable bucket stops the start.** Starting anyway would make an empty board on a new volume and copy it over the
  one in the bucket. A host that keeps restarting the container is louder than that.
- **A deploy key signs the backup in, not the [GitHub App](#github).** A leaked app key then can't reach
  the backup, and the backup works for an owner who never installs the app.
- **The server runs under Litestream, not beside it.** One stop signal then ends both in the right order, and if either
  dies the container does, so the host starts both again.

## Alternatives considered

| Option                                                   | Why not chosen                                                                                                        |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Pass the time zone to everything that reads a local time | Slots and Stats all use                 `Date`'s local methods; one missed would be wrong without a sign           |
| A time zone for each schedule                            | One owner, and one more thing to set for every rule                                                                   |
| A Litestream container beside the server's               | Railway's volumes attach to one service, and everyone would have to set up a second one                               |
| Trust any proxy's `X-Forwarded-For`                      | A client can start the list wherever the proxy adds to it. A short list of proxies known to replace it can be checked |
| Check the role in each route and tool                    | Every new route would have to remember to, and a timer has no route                                                   |
| Leave the local features in and let them fail            | "git: not found" doesn't say what to do, and a script would run on the cloud host                                     |
| Match two checkouts by folder name                       | Forks and generic names (`app`, `web`) would merge projects that have nothing to do with each other                   |

## Code map

| File                                                                                        | What it does                                                                           |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `apps/cortex/src/main.ts`                                                                   | Starts the server in the role                                                          |
| `apps/web/src/lib/signIn.logic.ts`                                                          | Going to sign in                                                                       |
| `apps/web/src/components/handoff/cloudRunner.logic.ts`                                      | What the menus say is missing                                                          |
| `apps/cortex/Dockerfile`, `scripts/bundle.ts`                                               | The image and what is bundled into it                                                  |
| `apps/cortex/src/entrypoint.ts`, `hosting.ts`                                               | What the image runs, and what it makes of the host's environment                       |
| `apps/cortex/src/trials.ts`                                                                 | The entry point above a new version on trial: its time limit and its next tries        |
| `apps/cortex/src/answering.ts`, `answer.ts`                                                 | The answer to a host's health check during an update, and the thread that gives it     |
| `.railway/railway.ts`                                                                       | The project on Railway                                                                 |
| `apps/server/src/integrations/updateCheck.ts`, `http/routes/cortexUpdate.ts`                | The daily check for a new version, and its route                                       |
| `packages/contracts/src/cortexUpdate.ts`, `releases.ts`                                     | How a Cortex is run, how far its update is, and reading GitHub's releases              |
| `apps/server/src/updates/updater.ts`                                                        | Cortex's half of its update: the download, the hold, the wait, cancelling              |
| `apps/server/src/updates/steps.ts`, `mark.ts`, `trial.ts`                                   | The other half, for the service and the image: the copy, the switch, going back, and what is written down |
| `apps/server/src/updates/service.ts`, `image.ts`, `imageLevel.ts`                           | What only the service does, what only the image does, and what a release needs of the image |
| `apps/server/src/updates/copy.ts`                                                           | The copy of all data, the space it needs, and putting it back                          |
| `apps/web/src/components/settings/cortex/CortexUpdateSection.tsx`, `cortexUpdate.logic.ts`  | Updates on the Cortex page: Update now, its progress, and the steps for each host      |
| `scripts/cortex-image.ts`                                                                   | The image's name and the tags a release gives it                                       |
| `.github/scripts/cortex-image-test.sh`                                                      | Runs the image with a volume and a bucket; `cortex-image-update-test.sh` updates it, `cortex-image-lib.sh` is shared |
| `apps/server/src/run.ts`                                                                    | `runServer`: what every entrypoint runs                                                |
| `apps/server/src/config.ts`                                                                 | The role's port, data dir and `cloudHomes`; `loadLocalRunner`, `localRunnerConfig`     |
| `packages/contracts/src/fleet/machineService.ts`                                                  | `localCortexEnv`: this computer's Cortex, with `local` sign-in and its runner          |
| `apps/server/src/signInConfig.ts`                                                           | The sign-in variables and what is refused                                              |
| `apps/server/src/http/publicGuard.ts`                                                       | The guard, `ownerOnly`, `asInternal`                                                   |
| `apps/server/src/http/managePaths.ts` | What only a device that can manage Cortex may do |
| `apps/server/src/http/readQueue.ts` | Reads one at a time, behind everything else |
| `apps/server/src/http/caller.ts`                                                            | `deviceOf`: whose credential a request came with                                       |
| `apps/server/src/http/routes/fleetConnect.ts`                                               | Where a machine connects                                                               |
| `apps/server/src/bucketConfig.ts`                                                           | The bucket's variables and its folders, for the image and the server                   |
| `apps/server/src/boards/onDisk.ts`                                                          | Where a server's databases are, for the image and the server                           |
| `apps/server/src/boards/bucketCopies.ts`                                                    | How far the list's copy is, and deleting the copies of deleted boards                  |
| `apps/server/src/integrations/bucket/`                                                      | The S3 client, the images' copies and how far the database's is                        |
| `apps/server/src/cortexBackup/`, `integrations/backup/`                                            | The backup to GitHub ([its code](backup.md#code-map))                                   |
| `apps/server/src/services/access/secrets.ts`                                                       | The encrypted store                                                                    |
| `apps/server/src/integrations/git/githubLogins.ts`                                          | Which login GitHub is reached with: the app or this computer's `gh`                    |
| `apps/server/src/integrations/git/githubApp.ts`, `http/routes/githubApp.ts`                     | The GitHub App: the manifest flow, tokens, status                                      |
| `apps/server/src/services/mergeClaims.ts`, `integrations/git/mergeBusy.ts`                      | One merge per task, and what else is at work on it                                     |
| `apps/web/src/components/settings/GithubConnection.tsx`, `githubApp.logic.ts`           | GitHub in Settings (`GithubConnection`)                                                   |
| `apps/web/src/components/settings/backup/BackupsPage.tsx`                                          | Both backups in Settings; the wording is in `backups.logic.ts`                         |
| `apps/server/src/http/proxy.ts`                                                             | Which forwarding headers are believed                                                  |
| `apps/server/src/http/pages.ts`                                                             | The layout and policy of the server's own pages                                        |
| `apps/server/src/http/routes/auth.ts`, `http/authCookies.ts`                                | Signing in and out, its pages and the two cookies                                      |
| `apps/server/src/http/routes/devices.ts`                                                    | `/api/session` and `/api/devices`                                                      |
| `apps/server/src/http/routes/connect.ts`, `http/connectPaths.ts`                            | Connecting an app: metadata, authorize, confirm, token, register                       |
| `apps/server/src/services/access/connectorAccess.ts`, `db/repos/connectorAccess.ts`                | Its codes, keys, renewals and registrations                                            |
| `apps/server/src/integrations/signIn/clientMetadata.ts`                                            | Reading an app's client metadata document, and checking callbacks                      |
| `apps/server/src/http/routes/cliSignIn.ts`, `services/access/cliSignIn.ts`                  | Signing a computer's [command line](cli.md) in                                         |
| `apps/server/src/mcp/connectorTools.ts`, `mcp/commandTools.ts`                             | What the app is told, and which tools it gets                                              |
| `apps/web/src/components/settings/devices/`, `apps/web/src/state/devices.ts`                | The Sign-in & devices page (what it says is `devices.logic.ts`, tested)                          |
| `apps/server/src/integrations/signIn/`                                                      | `SignInProvider`: WorkOS, OpenID Connect, Tailscale, passkey, `local` and the stand-in |
| `apps/server/src/http/routes/passkey.ts`, `http/passkeyScript.ts`                           | The passkey pages and their one script                                                 |
| `apps/server/src/services/access/passkeys.ts`, `db/repos/passkeys.ts`                              | The owner's passkeys and the setup code                                                |
| `apps/server/src/cli/signIn.ts`                                                              | `<id>-server sign-in setup`: the setup link                                            |
| `apps/web/src/components/settings/devices/SignInPart.tsx`, `apps/web/src/state/passkeys.ts` | The sign-in line and the passkeys on the Sign-in & devices page                                  |
| `apps/server/src/localRunner.ts`                                                            | [This computer's runner](#this-computers-runner): starting it and joining it to Cortex |
| `packages/contracts/src/timeZone.ts`, `apps/server/src/services/timeZone.ts`                | Time zone names, and switching the process to one                                      |
| `apps/web/src/lib/boardClock.logic.ts`                                                      | Which zone times show in, and when it is named                                         |
| `apps/server/src/services/access/devices.ts`, `services/access/credentials.ts`                            | Issuing, checking and revoking credentials                                             |
| `packages/contracts/src/access/devices.ts`                                                         | Devices, the session and their paths                                                   |
| `apps/server/src/services/approvals.ts`, `services/requester.ts`                            | The approval gate, and who a change is made for                                        |
| `packages/contracts/src/access/approvals.ts`                                                       | Origins, approvals and how both are worded                                             |
| `apps/web/src/components/sail/gate.logic.ts`                                                | What the Sail section says of them                                                     |
| `apps/server/src/integrations/cortex.ts`                                                    | `CLOUD_STANDS`, `inTheCloud`, `withoutComputer`                                        |
| `apps/server/src/mcp/cortexTools.ts`                                                        | `CORTEX_INSTRUCTIONS` and the tools that refuse                                        |
| `packages/contracts/src/fleet/workPlace.ts`, `apps/server/src/services/machines/workPlaces.ts`             | Where work without a task runs, and which machine has it                               |
| `apps/server/src/fleet/cortex/workWait.ts`                                            | Why it doesn't run now, and `GET /api/sail/places`                                     |
| `apps/server/src/fleet/cortex/remoteWork.ts`, `fleet/runner/runnerWork.ts`             | Runs sent to a machine: the server's side and the machine's                            |
| `apps/server/src/mcp/sentRunTools.ts`                                                       | The board tools of a run on a machine                                                  |
| `apps/server/src/services/automationRequests.ts`, `commands/actions/automations.ts`                | What agents write, and the owner's yes                                                 |
| `apps/server/src/services/repoPrReviews.ts`                                                 | Other people's pull requests, reviewed here or by a machine                            |
| `apps/web/src/components/sail/PlacesSection.tsx`, `AutomationRequestReview.tsx`             | The machines on the Automations page, and the review page of what an agent wrote              |
| `apps/server/src/errors.ts`                                                                 | `needsRunner`                                                                          |
| `apps/server/src/services/projects.ts`                                                      | Finding a project by folder or repository                                              |
| `apps/server/src/services/backup/restore.ts`                                                | `assertCloudDump`: which backups Cortex restores                                       |
| `packages/contracts/src/repository.ts`                                                      | `repositoryAddressOf`, `repositoryName`, `remoteRepo`                                  |
