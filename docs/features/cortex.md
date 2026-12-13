# Cortex

Board tasks: #339, #341 (epic #357).

Cortex is the board as a cloud server: the same server as on a computer, started in the `cortex` role, with no project
folders, terminals or agents of its own. It holds tasks, plans, the Logbook and links, and serves the same REST, SSE and
MCP. Why it is a role and not a second server is in [ADR 0025](../decisions/0025-cortex-cloud-server.md), with the
whole design.

The role and its sign-in are built, so it can be reached at a public address. It serves no web app yet, has no image to
host it from, and no runner can connect to it.

## How it works

### Starting it

`apps/cortex` calls `runServer` (`apps/server/src/run.ts`) with `brandEnv("ROLE")=cortex`; the server started any other
way with that variable behaves the same. `config.ts` gives the role its own defaults: port 4319, data dir
`~/.<id>-cortex`, no web app. It refuses `brandEnv("BIND")=private`,
and doesn't start without [sign-in](#setting-up-sign-in). The folders where other roles look for the user's
skills, sessions and T3 Code (`cloudHomes`) point inside the data dir at one that is never made, so that whatever is
on the host isn't taken for the user's.

`pnpm sandbox --cortex` runs one beside the sandbox's board, with a throwaway data dir, a free port and a stand-in for
the sign-in service.

### Sign-in and devices

A Cortex has one owner. They sign in with WorkOS AuthKit, on its own page: a passkey, or a code by email when the
passkey is gone. Why it is built this way is in [ADR 0026](../decisions/0026-cortex-sign-in-and-devices.md).

1. Opening any page sends a browser that isn't signed in to `/auth/sign-in`, which goes on to WorkOS with a fresh state
   and a PKCE challenge, kept for ten minutes in a signed cookie.
2. WorkOS sends it back to `/auth/callback`. The state has to be the one this browser set out with, the code is traded
   for the account, and its address has to be verified and the owner's.
3. The browser becomes a device and gets its credential in a cookie: HttpOnly, Secure, SameSite=Lax and `__Host-`, so no
   script, plain http or neighbouring site gets at it. It goes back to the page it asked for.

Each sign-in asks for the passkey again (`max_age=0`), or WorkOS's own session would sign a browser back in after it was
signed out. A browser stays signed in for 90 days. `POST /auth/sign-out` revokes its credential, so a copy of the
cookie is worth nothing either. Ten failed sign-ins in a minute from one address refuse that address for the rest of it;
one still waiting for WorkOS's answer counts as failed until it succeeds.

#### Setting up sign-in

Cortex reads these from its environment when it starts and names every one that is missing. On Railway they are the
service's **Variables**.

| Variable | What goes in it |
| -------- | --------------- |
| `ABOARD_WORKOS_API_KEY` | The WorkOS API key (`sk_…`) |
| `ABOARD_WORKOS_CLIENT_ID` | The WorkOS client ID (`client_…`) |
| `ABOARD_WORKOS_REDIRECT_URL` | `https://<railway address>/auth/callback`. Its address is also the only one Cortex answers to |
| `ABOARD_COOKIE_SECRET` | At least 32 random characters: `openssl rand -base64 32`. A new one signs every browser out |
| `ABOARD_OWNER_EMAIL` | The owner's email address, the one account let in. Another one signs every browser out; revoke the old owner's `client` and `runner` devices yourself |
| `ABOARD_BIND` | `public` on Railway, to listen beyond the container |
| `ABOARD_PROXY` | `railway` on Railway ([below](#behind-a-proxy)) |
| `ABOARD_PORT` | The port Railway sends the public address to (its **target port**); 4319 unless set |

The prefix is `brandEnv`'s. In the WorkOS dashboard:

1. **Authentication:** switch on Passkey and Magic Auth (the code by email), and switch the other methods off.
2. Switch sign-up off and add the owner under **Users**, with the address in `ABOARD_OWNER_EMAIL`. Cortex refuses any
   other account either way; this keeps strangers from making one.
3. **Applications** → the application → **Redirects:** add the value of `ABOARD_WORKOS_REDIRECT_URL` as a redirect URI,
   and `https://<railway address>/auth/sign-in` as the initiate login URI.

To try the real service from a computer, use `http://127.0.0.1:4319/auth/callback` in both places, leave out `ABOARD_BIND`
and `ABOARD_PROXY`, and open `http://127.0.0.1:4319`. `ABOARD_SIGN_IN=stand-in` needs none of the keys: a page with a
button signs anyone in, so it is refused with `ABOARD_BIND=public` or `ABOARD_PROXY`.

#### Devices

Each credential belongs to one device and is revoked by itself. The server keeps only its hash.

| Kind | Who holds it | How it is sent | What it opens |
| ---- | ------------ | -------------- | ------------- |
| `browser` | A browser the owner signed in with | The cookie | The board, and the owner's devices |
| `client` | An app or an agent | `Authorization: Bearer` | The board: REST, `/events` and `/mcp` |
| `runner` | A machine | `Authorization: Bearer` | `/fleet/*` only, where nothing answers yet |

| Route | What it does |
| ----- | ------------ |
| `GET /api/session` | Whose credential this is, and whether it is the owner's browser. Any kind may ask |
| `GET /api/devices` | The devices, and which is this browser |
| `POST /api/devices` `{kind, name}` | Adds a `client` or a `runner`. The answer is the only place its token is ever shown |
| `PATCH /api/devices/:id` `{name}` | Renames it |
| `DELETE /api/devices/:id` | Revokes it: its next request gets a 401, and its live updates end before anything more is sent |

`/api/devices` is for a signed-in browser only. A program's credential gets a 403, Claude's connector's included, and no
MCP tool reaches it: an agent could otherwise be talked into adding a device by something it read.

There is no page for devices yet. Until the web app has one, add an agent from the browser's console on the signed-in
page:

```js
await (
  await fetch("/api/devices", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "client", name: "Laptop" }),
  })
).json();
```

and give the agent its `token`:

```sh
claude mcp add --transport http aboard https://<railway address>/mcp --header "Authorization: Bearer <token>"
```

Devices aren't in a backup. On another server the owner signs in and adds them again.

#### The guard

`http/publicGuard.ts` stands before every route in place of the localhost guard. In order:

1. `GET /api/health` is answered to anyone: Railway asks for it directly, under a name of its own.
2. The peer is this computer or, with `BIND=public`, on a private network, which is where a host's proxy comes from.
3. The proxy's headers are right ([below](#behind-a-proxy)).
4. `Host` is the server's own address, and so is `Origin` when there is one. A write with a browser's cookie needs one.
5. The sign-in pages need no credential. Everything else does, a path that doesn't exist included. A page goes to
   sign in; a program gets a 401.

A 401 means there is no valid credential, a 403 that this one, or this caller, may not.

#### Behind a proxy

Anyone can send the headers a proxy adds. With `ABOARD_PROXY` unset, a request with any of them is refused. With
`railway`, they have to be what [Railway sets](https://docs.railway.com/networking/public-networking/specs-and-limits):
one address in `X-Real-IP`, `https` in `X-Forwarded-Proto` and, when it is there, the server's own address in
`X-Forwarded-Host`. `Forwarded`, which Railway doesn't set, is refused. `X-Forwarded-For` is never read, since a client
can start the list. Another proxy needs its own rules in `http/proxy.ts`.

A refusal for the peer, a header or the `Host` answers only `Forbidden …`; the server's log says why
(`[guard] refused a request: x-real-ip is missing`), at most once a minute for each reason. Look there first when a new
deployment answers 403 to everything.

### What needs a runner

Anything that uses the user's own computer answers `NEEDS_RUNNER` (HTTP 409), and the message names what was asked
for: "Starting an agent session needs a runner. …". REST and MCP give the same answer, because it comes from below both:

| Where | What it refuses |
| ----- | --------------- |
| Integrations (`CLOUD_STANDS` in `integrations/cortex.ts`) | Sessions, T3 Code, terminals, transcripts, plan limits, agent apps and their models, connecting a machine, an epic's integration branch, proposing a checklist |
| Services | Local review rounds, ticket imports, attaching images by path (`update_step`), giving a project a folder, accepting a suggested change to a skill, automations that start an agent, a command or a script |
| A few routes (`http/cortex.ts`) | What reaches the computer by neither: browsing folders, installing skills, testing a script, the local review prompt, running Orchestrate |
| MCP tools (`mcp/cortexTools.ts`) | `start_task_thread`, `message_task_thread`, `get_session_transcript`, `start_review` and `draft_automation`, before their own checks, which would blame T3 Code or the task, or promise a Preview that never runs |

`CLOUD_STANDS` lists every method of `Integrations`, so a new one doesn't compile until it says whether it works in the
cloud. Below it, `withoutComputer` replaces everything that starts a process for a project (agents, shells, scripts,
terminals, git) with the same refusal, so a path the table misses finds nothing to run. The backup alone keeps a git,
for its clone in the data dir.

What only changes the board or asks a git host keeps working: PR state and merging, GitHub issue and milestone
imports, recurring tasks, auto-archive, digests, notifications and backups. Those read GitHub through a `gh` on the
host, so they need one that is logged in.

Some things are quietly off rather than refused, since nobody asked for them: auto-review opens no round when a task
moves to Review, and results don't ask an agent to link its own session, to attach screenshots (the instructions
say to put them in the PR) or to have the user choose an epic's delivery, since an integration branch can't be made.

The review and planning skills aren't offered for [suggested changes](suggestions.md) either, since accepting one saves
a skill file. The prompts of custom automations are, as they are stored on the board.

`get_task` lists a task's images by URL (`/api/attachments/<id>`) rather than by a path the agent can't open.

### Sail

An automation that starts an agent, a command or a script is blocked, with the reason on its row. It can't be switched
on, and it isn't listed under **Needs you**, since nothing the user can set up unblocks it. `runsWithoutComputer`
(`sail/placement.ts`) tells the two kinds apart. A custom automation
can still be imported over REST and comes in in Preview as on a board, but it records nothing. The digest works without an agent, so it can be switched on; set to be
written by one, it comes out plain and its note says why.

### After a restart

What a runner did while the server was down is unknown, so nothing about runners is counted from before the start. The
waits (whether held tasks can be judged yet, a start nobody answered, a silent job, the next try of a route) are in
memory and begin when the process does ([Fleet](fleet.md#after-a-restart)).

### Projects by repository

A project has a `repository`: the address of its git repository, `github.com/owner/repo`, beside its folder. Any form
of a git remote, the repository's web page or the address itself gives the same one, in lower case
(`repositoryAddressOf` in contracts). A path isn't one, and is refused.

The REST project routes take and return it, and the MCP tools take it as `repository` (and `moveToRepository` in
`update_task`). How a project is found:

| | On a board | In Cortex |
| - | ---------- | --------- |
| Key | The folder. Two projects may share a repository | The repository. A second project of one is a `CONFLICT`; an archived one comes back instead |
| `projectId` | Wins | Wins |
| `workspacePath` | Wins over the repository | Ignored beside a repository. Alone it is `NEEDS_RUNNER`, saying what to pass |
| `repository` | Used when no folder matches. If several projects share it, the call is refused and lists them | Finds the project |
| Neither matches, on a write that may create | A project with the folder, and the address if given | A project named after the repository |

A project with no repository, such as General, works in both.

Backups match projects between boards by the same address, so a machine's tasks can be imported into Cortex and the
other way round. A local review round still waiting for its reviewer is left behind, as it would hold the PR back for good. A whole board's backup is refused if its projects have folders or share a repository
(`assertCloudDump`): they would come back in lanes no agent could name. Cortex restores its own backups.

`pnpm backup restore-task` refuses while a Cortex runs on the data dir, as it has no credential to call it with: stop
Cortex first. To put a task back while it runs, send the dump with a `client` credential to
`POST /api/backup/restore-task` (`{dump, number}`), which is what the command does on a board.

On a board the address fills itself in: `integrations/repositoryAddresses.ts` runs `git remote get-url origin` in each
project folder that has none, when the board starts and when a project is added, moved or cleared. It never replaces an
address that is there. Moving a project to another folder clears the address, unless the same change gives one, so that it is
read again. A folder with no usable `origin` is asked once per start. With the pollers off nothing is read.

The web app doesn't show the address yet.

## Decisions

- **`NEEDS_RUNNER` is a 409, not a 501.** A proxy or browser may cache a 501, and what is refused today works once a
  runner can do it.
- **A shared repository is never guessed at.** On a board with two folders of one repository, picking the first would
  file tasks in the wrong lane without anyone noticing. The refusal lists both ids.
- **The address column isn't unique.** A board allows what Cortex doesn't, and both run the same migrations. Cortex's
  rule is in `services/projects.ts`.
- **A workspace path isn't turned into a repository.** The server can't read the folder, and the agent can: one
  command gives it the address.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Check the role in each route and tool | Every new route would have to remember to, and a timer has no route |
| Leave the local features in and let them fail | "git: not found" doesn't say what to do, and a script would run on the cloud host |
| Match two checkouts by folder name | Forks and generic names (`app`, `web`) would merge projects that have nothing to do with each other |

## Code map

| File | What it does |
| ---- | ------------ |
| `apps/cortex/src/main.ts` | Starts the server in the role |
| `apps/server/src/run.ts` | `runServer`: what every entrypoint runs |
| `apps/server/src/config.ts` | The role's port, data dir and `cloudHomes` |
| `apps/server/src/signInConfig.ts` | The sign-in variables and what is refused |
| `apps/server/src/http/publicGuard.ts` | The guard, `deviceOf`, `ownerOnly`, `asInternal` |
| `apps/server/src/http/proxy.ts` | Which forwarding headers are believed |
| `apps/server/src/http/routes/auth.ts`, `http/authCookies.ts` | Signing in and out, its pages and the two cookies |
| `apps/server/src/http/routes/devices.ts` | `/api/session` and `/api/devices` |
| `apps/server/src/integrations/signIn/` | `SignInProvider`: WorkOS and the stand-in |
| `apps/server/src/services/devices.ts`, `services/credentials.ts` | Issuing, checking and revoking credentials |
| `packages/contracts/src/devices.ts` | Devices, the session and their paths |
| `apps/server/src/integrations/cortex.ts` | `CLOUD_STANDS`, `inTheCloud`, `withoutComputer` |
| `apps/server/src/http/cortex.ts` | The routes that refuse by themselves |
| `apps/server/src/mcp/cortexTools.ts` | `CORTEX_INSTRUCTIONS` and the tools that refuse |
| `apps/server/src/errors.ts` | `needsRunner` |
| `apps/server/src/services/projects.ts` | Finding a project by folder or repository |
| `apps/server/src/services/backup/restore.ts` | `assertCloudDump`: which backups Cortex restores |
| `apps/server/src/integrations/repositoryAddresses.ts` | Reads each folder's `origin` |
| `packages/contracts/src/repository.ts` | `repositoryAddressOf`, `repositoryName`, `remoteRepo` |
