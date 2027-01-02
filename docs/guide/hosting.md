# Hosting a board in the cloud

**Cortex**, the server that holds your boards, normally runs on your computer ([installing](install.md)), and is gone
while that computer is off. This guide puts it on a server you host instead: on [Railway](#railway), or on
[any machine with Docker](#any-machine-with-docker), such as a mini PC at home. It is optional, and one person's: only
you can sign in.

You open it in any browser, agents can write tasks and plans to it from anywhere over MCP, and your machines
[connect to it](#connecting-a-machine) and run T3 Code threads and [Sail](#sail-on-your-machines) for it. It reads and merges GitHub pull requests through a [GitHub App](#github) of its own. [What works and what doesn't](../features/cortex.md#what-needs-a-runner).

The image is `ghcr.io/alexsandilands/aboard-cortex`, for x86 and ARM. Every release of the app has one with its version
(`:1.4.2`), and `:latest` is the newest. A release candidate has only its own version (`:1.5.0-rc.1`), so you never get one
without asking for it.

You need three things:

1. **An address with https**, which Railway gives you and [Tailscale](#over-tailscale) or [Caddy](#public-https-with-caddy)
   can give a machine of yours.
2. **A way to sign in**: [passkeys](#passkeys) the server keeps itself, your [tailnet login](#tailscale), an
   [OpenID Connect](#openid-connect) provider you already use, or a [WorkOS](#workos) account.
3. **A backup**: a bucket in any S3-compatible storage, a [private GitHub repository](#backing-up-to-github), or both.
   Without one, a lost disk is a lost board.

## Sign-in

Choose how you sign in with `ABOARD_SIGN_IN`. Whichever you choose, only you get in.

| `ABOARD_SIGN_IN` | You sign in with                                                                    | Needs                                                      |
| ---------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `passkey`        | A passkey the server keeps, on your phone, laptop or security key                   | Nothing else: no account anywhere                          |
| `tailscale`      | Your tailnet login, on a device in your tailnet                                     | The server on a machine of yours, behind `tailscale serve` |
| `oidc`           | An OpenID Connect provider you already use: Google, Authentik, Pocket ID, Keycloak… | An app registered with it                                  |
| `workos` (unset) | [WorkOS](https://workos.com): a passkey, or a code by email                         | A WorkOS account                                           |

Every way needs these too, and the server names whatever is missing when it doesn't start:

| Variable               | Value                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ABOARD_PUBLIC_URL`    | `https://<address>`, the address you open it at. The server answers at that one only. Not needed on Railway            |
| `ABOARD_COOKIE_SECRET` | At least 32 random characters: `openssl rand -base64 32`. `.railway/railway.ts` makes one for you        |
| `ABOARD_PROXY`         | What serves the https: `tailscale`, or `caddy`, which also fits [other proxies](#another-proxy). Not needed on Railway |

**Settings → Sign-in & devices** says which way the server uses. To change it, change the variables and start the
server again.

### Passkeys

Set `ABOARD_SIGN_IN=passkey`. Nothing else: the server keeps your passkeys itself.

The first one is added with a link only the server's machine can make. Once the server is up, run on that machine:

- with Docker: `docker compose exec cortex node /app/entrypoint.mjs sign-in setup`
- on Railway: `railway ssh`, then `node /app/entrypoint.mjs sign-in setup`
- installed with the app: `aboard-server sign-in setup`

It prints a link. Open it on the device that is to keep the passkey, within 30 minutes; it works once. Your device asks
you to unlock it, and you are signed in. Add more passkeys (your phone, a second laptop, a security key) in
**Settings → Sign-in & devices**, under **Your passkeys**, so that losing one device doesn't lock you out.

If you lose every passkey, run the same command again: whoever can run commands on the server's machine is its owner.

A passkey belongs to the address it was made at. If the server moves to another address, add your passkeys again there.

### Tailscale

For a server on a machine of yours that you open from your other devices over your tailnet. `tailscale serve` tells the
server who is asking, and only your login is let in. Not on Windows: there, use [passkeys](#passkeys) behind
`tailscale serve`.

```sh
ABOARD_SIGN_IN=tailscale
ABOARD_OWNER_EMAIL=you@github     # your tailnet login, as the Tailscale admin console shows it
ABOARD_PROXY=tailscale
ABOARD_BIND=loopback
ABOARD_PUBLIC_URL=https://<machine>.<tailnet>.ts.net
```

`tailscale serve` reaches the server on a socket in the server's data folder, `serve/tailscale.sock`, which only the
server's user (and Tailscale, which runs as root) can open: any program on the machine could claim to be you over a
port. A program that runs as the server's user can still open it, and sign in as you: it could read the server's
data anyway. So don't run agents or other people's programs as that user; where they do, sign in with a passkey. Point
serve at it instead of a port:

- installed with the app: `tailscale serve --bg "unix:$HOME/.aboard-cortex/serve/tailscale.sock"`
- with Docker: give the socket's folder a place on the host. In `compose.yaml`, add `./serve:/data/serve` to `volumes`
  and drop `ports`, then from that folder run `sudo tailscale serve --bg "unix:$PWD/serve/tailscale.sock"`. The folder is
  the container's user's (uid 1000), so on a host where that is a person's account, they and their programs can open
  it too, and sign in as you.

Funnel and tagged devices carry no login, so they can't sign in. To shut a device out, remove it from your tailnet.

### OpenID Connect

Register an app with your provider (a "web application" or "confidential client"):

- **Redirect URI:** `https://<address>/auth/callback`
- **Scopes:** `openid` and `email`

Then:

| Variable                    | Value                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ABOARD_SIGN_IN`            | `oidc`                                                                                                                                              |
| `ABOARD_OIDC_ISSUER`        | The provider's issuer URL: `https://accounts.google.com`, or your Authentik application's, such as `https://auth.example.com/application/o/aboard/` |
| `ABOARD_OIDC_CLIENT_ID`     | The app's client ID                                                                                                                                 |
| `ABOARD_OIDC_CLIENT_SECRET` | The app's client secret                                                                                                                             |
| `ABOARD_OWNER_EMAIL`        | Your email address there. It has to be verified with the provider; nobody else is let in                                                            |

The server reads the provider's settings from `<issuer>/.well-known/openid-configuration`, so the issuer has to be
exactly what the provider calls itself. It asks you to sign in again each time, where the provider allows it.

### WorkOS

In the [WorkOS dashboard](https://dashboard.workos.com), with your server's address in place of `<address>`:

1. **Authentication:** switch on **Passkey** and **Magic Auth** (a code by email, for when the passkey is gone), and switch
   the other methods off.
2. Switch sign-up off, and add yourself under **Users**.
3. **Applications** → your application → **Redirects:** add `https://<address>/auth/callback` as a redirect URI, and
   `https://<address>/auth/sign-in` as the initiate login URI.
4. Copy the **API key** (`sk_…`) and the **client ID** (`client_…`).

| Variable                  | Value                                               |
| ------------------------- | --------------------------------------------------- |
| `ABOARD_WORKOS_API_KEY`   | The API key                                         |
| `ABOARD_WORKOS_CLIENT_ID` | The client ID                                       |
| `ABOARD_OWNER_EMAIL`      | Your email address in WorkOS. Nobody else is let in |

A server set up before `ABOARD_PUBLIC_URL` existed has `ABOARD_WORKOS_REDIRECT_URL` (`https://<address>/auth/callback`)
instead, which still works.

## Railway

<!-- Add the "Deploy on Railway" button back here and in README.md once the template is published (docs/features/cortex.md, "On Railway"). -->

Set the server up with Railway's CLI or by hand. Once it runs, sign in at its address. To sign in with
[passkeys](#passkeys) or [OpenID Connect](#openid-connect) instead of WorkOS, set `ABOARD_SIGN_IN` and that way's
variables under **Variables** (the WorkOS ones can then stay empty), and redeploy.

- **With Railway's CLI.** The repo has the same setup as a file, [`.railway/railway.ts`](../../.railway/railway.ts).
  1. The file runs the `:latest` image. While there is none yet, because only release candidates have come out, write the
     version of one as `VERSION` in it, such as `1.5.0-rc.1`.
  2. In a checkout, after `pnpm install`: `railway login`, `railway init`, `railway config plan` to see what it makes, then
     `railway config apply`. The first deployment fails, since it has no address and no keys yet.
  3. Under the service's **Settings → Networking**, click **Generate Domain** with port 4319, and add the address to WorkOS
     ([WorkOS](#workos), step 3).
  4. Under **Variables**, add `ABOARD_WORKOS_API_KEY`, `ABOARD_WORKOS_CLIENT_ID` and `ABOARD_OWNER_EMAIL` (or
     [another way's](#sign-in) variables), then click **Deploy**. A deployment keeps the address it started with, so after changing the domain, **Redeploy**.
  5. In the service's **Backups** tab, check that the **Daily** schedule is on, or switch it on. That is what you
     [go back to an earlier day](#going-back-to-an-earlier-time) with.
  6. Before you ever apply the file again, run `railway config plan`. Railway chose the disk's region and size when it made
     it, and the file doesn't name them, so the plan shows a destructive change that clears both. Don't apply that:
     write the two values it shows as `DISK` in the file, such as `{ region: "asia-southeast1-eqsg3a", sizeMB: 50_000 }`,
     and plan again until the disk isn't in it. Give `VERSION` the version you run too, if you changed it on Railway.
- **By hand.** Make a service from the Docker image, attach a volume at `/data`, set `PORT` to `4319`, set the health check
  path to `/api/health`, generate a domain with port 4319, then set the [sign-in variables](#sign-in), the cookie secret too, and deploy. For backups,
  switch on the **Daily** schedule in the service's **Backups** tab, add a bucket to the project, and set the
  [bucket variables](#backups), each as a reference to the bucket's own (`${{<bucket>.ACCESS_KEY_ID}}`). Set
  `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` to `30`, so that the last changes reach the bucket when the server stops.

Railway asks the server for `/api/health` every 30 seconds or so, and restarts it when it repeatedly gets no answer. If the server
restarts and you didn't deploy anything, look in the service's **Deployments** tab: the active deployment says how often that happened.

With a domain of your own, set `ABOARD_PUBLIC_URL` to `https://<your domain>` yourself (or, with WorkOS set up before it,
`ABOARD_WORKOS_REDIRECT_URL` to `https://<your domain>/auth/callback`). The server answers at one address only.

## Any machine with Docker

Put this in a folder as `compose.yaml`:

```yaml
services:
  cortex:
    image: ghcr.io/alexsandilands/aboard-cortex:latest
    restart: unless-stopped
    env_file: cortex.env
    ports: ["127.0.0.1:4319:4319"]
    volumes: ["data:/data"]
    stop_grace_period: 30s
volumes:
  data:
```

and the settings beside it as `cortex.env`, which holds secrets, so keep it to yourself (`chmod 600 cortex.env`):

```sh
ABOARD_SIGN_IN=passkey
ABOARD_PUBLIC_URL=https://<address>
ABOARD_COOKIE_SECRET=<openssl rand -base64 32>
ABOARD_PROXY=tailscale
```

That signs you in with [passkeys](#passkeys); for [another way](#sign-in), add its variables instead.

Then `docker compose up -d`. `docker compose ps` says `healthy` once it answers, and `docker compose logs cortex` says why
when it doesn't.

The server speaks plain http to a proxy on the same machine or private network, and the proxy serves the https. How you
reach the server is up to you. Here are two ways to do it, and what [any other proxy](#another-proxy) has to send.

### Over Tailscale

Only your own devices can reach the server, and nothing is open to the internet. On the machine, with
[HTTPS certificates](https://tailscale.com/kb/1153/enabling-https) switched on for your tailnet:

```sh
tailscale serve --bg 4319
```

It prints the address, `https://<machine>.<tailnet>.ts.net`. Use that one as `ABOARD_PUBLIC_URL`, with
`ABOARD_PROXY=tailscale`. To sign in with your tailnet login, see [Tailscale](#tailscale), which points serve at a
socket instead of the port; passkeys, an OpenID Connect
provider and WorkOS work here too, and none of them needs to reach the server.

### Public https with Caddy

For a machine that the internet can reach on ports 80 and 443, with a domain that points at it. Add Caddy to
`compose.yaml`; it gets the certificate by itself:

```yaml
services:
  caddy:
    image: caddy:2
    restart: unless-stopped
    command: caddy reverse-proxy --from board.example.com --to cortex:4319
    ports: ["80:80", "443:443"]
    volumes: ["caddy:/data"]
volumes:
  caddy:
```

Set `ABOARD_PROXY=caddy` and `ABOARD_PUBLIC_URL=https://board.example.com`. `cortex` no longer
needs its `ports`, as Caddy reaches it inside Docker. A Caddy you already run works the same:
`reverse_proxy 127.0.0.1:4319` in the site's block.

### Another proxy

Any proxy that serves https will do. Set `ABOARD_PROXY=caddy`, and have the proxy send the same headers as Caddy: the `Host`
the browser asked for, the client's address alone in `X-Forwarded-For` (in place of what the client sent, not added to it),
`https` in `X-Forwarded-Proto`, and no `X-Real-IP` or `Forwarded`. It must also pass WebSockets on, which is how machines
stay connected. For nginx, the `map` goes beside the `server` block and the `location` inside it:

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  '' close;
}

location / {
  proxy_pass http://127.0.0.1:4319;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $connection_upgrade;
  proxy_set_header Host $http_host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto https;
  proxy_set_header X-Real-IP "";
  proxy_set_header Forwarded "";
  proxy_buffering off;
  client_max_body_size 0;
}
```

A request with the wrong headers gets a 403, and `docker compose logs cortex` says which header it was.

## Using the board

Open the address and sign in. It works as Cortex on your computer does:

- Agents run on your machines, never on the server. [Connect one](#connecting-a-machine), give the project its repository
  under **Settings → Projects**, and [choose a machine](#choosing-where-a-task-runs) for the task. A T3 Code thread then
  starts there. Until that is done, the hand-off menu says what is missing.
- A Claude Code or Codex session for a task starts on the task's machine, in tmux, rather than in a terminal window: see
  [Terminal sessions](#terminal-sessions). Planning sessions can't be started from it; copy the prompt instead.
- When the connection drops, the board stays on screen and can be read but not changed. It reconnects by itself.
- **Sign out** is at the bottom of the sidebar. Cortex on your computer has none, as it signs nobody in.

A server can hold [several boards](boards.md), all opened with the same sign-in.

To bring the boards you had on your computer before Cortex, see
[Bringing your old boards into Cortex](install.md#bringing-your-old-boards-into-cortex). To copy a board between two
servers, use [board files](boards.md#copy-a-board-to-another-server).

### Terminal sessions

The server has no terminal, so a session you start from a task's hand-off menu runs on the machine that holds the task,
or the one it is set to run on. Only you can start one, and starting it approves the task.

- The dialog's folders, branches and agents come from that machine. An agent it can't start there is greyed out with the
  reason, such as tmux or the CLI not being installed. Windows machines have no tmux, so sessions can't start there.
- The session runs in tmux on the machine. Click **Copy command** in the message that says it started, then run it on
  that machine, or over SSH, to open the session.
- Opening the session again from the task leaves one that is still running alone, and resumes one that ended.

### On your phone

Install the board and it opens from your home screen, full screen and with no browser bar. Open its address in the
phone's browser and sign in first, then:

- **Android** (Chrome): open the **⋮** menu and choose **Add to home screen**, then **Install**. Chrome may also offer it by
  itself.
- **iPhone or iPad** (Safari): tap **Share**, then **Add to Home Screen**. The app keeps its own sign-in, so it may ask you
  to sign in once more.

One install covers every board on the server: switch between them inside the app. The address has to be https, which every
way of hosting above gives you. Chrome and Edge on a computer can install it too.

A new version of Cortex needs no new install: the app has it the next time it starts. If it was open during the update, close it
and open it again. It keeps nothing for offline use, so it needs a connection to start.

### In the desktop app

Once the server is up, point the desktop app at it. The app shows one Cortex, and this computer runs its tasks
([installing](install.md)).

1. Choose **Somewhere else** on the app's first run, or, if you chose before, after **Change…** under **Settings › Cortex** or
   **Where the server runs…** in the tray menu.
   Type the server's address and click **Connect**, then **Sign in**.
2. Your browser opens at the server, where you sign in as usual and click **Let the app sign in**. The app is signed in
   once the browser says you can close it. If you cancel, or take more than ten minutes, the app says so.
3. The app opens the server's default board, and this computer joins the server as one of its machines by itself. Pick
   another board from the tray menu.

- The app is a device of its own under **Settings → Sign-in & devices**, named after your computer. Signing out in the
  app or there signs it out.
- If another device already manages the server, [allow the app](#who-can-manage-cortex) there. Until then the boards work
  in it, and this computer joins as a machine within half a minute of your yes.
- When the server can't be reached, the app says so, with **Try again** and **Choose where the server runs**.

### Its time zone

The first time you open the board, it takes your browser's time zone and says so once. Your automations' schedules,
Orchestrate's checks, recurring tasks and the days in Stats go by it. Change it under **Settings → Cortex → Time zone**.

- It stays the same when you travel. Times then show with the zone's name, such as "Mondays at 09:00 (Europe/London)",
  and the setting offers the zone your browser is in, with **Use it**.
- After a change, schedules carry on from that moment: nothing runs twice, and a time the clock jumped over is skipped.

## Connecting an agent

On a computer that runs the server's tasks, agents need no credential: they use that computer's runner, which passes
their calls on ([connecting agents](connect-agents.md)). An agent anywhere else gets a credential of its own, which you
can take back.

1. In **Settings → Sign-in & devices**, click **Add…** under **Connected apps** and give it a name, such as "Claude Code on my laptop".
2. Pick the agent app and copy what the window shows: a command to run, or lines for Codex's config file. It is shown this once.
3. Start the agent right away. The window says **Connected** once it has reached the server. A credential nobody uses within
   10 minutes stops working; after its first use it lasts until you disconnect it.

T3 Code runs the same agent apps, so set up the one it runs.

An assistant you talk to, such as Claude or ChatGPT, connects by signing in instead: see
[Connecting an assistant app](connect-an-app.md).

## Your devices

**Settings → Sign-in & devices** has these parts. Each row's **⋯** menu renames it or takes it away.

- **Your passkeys**, or the account you [sign in](#sign-in) with. **Add passkey** adds one on the device you are using, or on a
  phone or security key it offers. The last one can't be removed, so that you can always sign in.
- **Where you're signed in**: the browsers and desktop apps you use the server in. **Sign out everywhere else…** is for a
  lost phone or a borrowed computer; connected apps, command lines and machines stay connected.
- **Connected apps**: assistants and scripts that use your boards for you, such as Claude. **Disconnect…** takes one's
  access away at once.
- **Command lines**: the computers where you signed in to [the command line](command-line.md), once there is one. **Sign out…** ends
  one's key at once.

Machines are on [the Cortex page](fleet.md): **Remove…** there takes a machine's access away. Look through the lists after
[going back to an earlier backup](#going-back-to-an-earlier-time): what you signed out or disconnected since then is let in again.

### Who can manage Cortex

A device you sign in on can use your boards, approve tasks and start agents right away. It can't change the server until
you allow it: machines, sign-in, boards, backups, moving the server, and Sail's automations and limits. So a phone or a
borrowed computer can't take the server from you.

To allow a device, do one of these:

- On the new device, open **Settings → Cortex** and choose **Ask to manage Cortex**. Your other devices show it in the bell and
  as a pop-up. Choose **Allow** there, only if it is you who asked, and the page opens on the new device by itself.
- On a device that can manage Cortex, open the other one's **⋯** menu under **Where you're signed in** and switch on **Can manage
  Cortex**.
- For the desktop app, switch it on in the machine's settings on the Cortex page.

Any device can pause and resume Sail. Agents, machines and connected apps can never manage Cortex, but an assistant you connected
can do [a few things to the server](connect-an-app.md#what-it-can-do) when you say yes to them.

You can always get back in. The last device that can manage Cortex can't be switched off, and if you sign out of it, the
next browser to sign in can. The desktop app can't by signing in: allow it from a browser. If you can't reach any device
that can, or you cleared the cookies of the last one (it stays listed for up to 90 days), run this on the server's
machine, with an id from the first command's list as `<id>`, then reload the page:

- with Docker: `docker compose exec cortex node /app/entrypoint.mjs sign-in devices`, then
  `docker compose exec cortex node /app/entrypoint.mjs sign-in allow <id>`
- on Railway: `railway ssh`, then `node /app/entrypoint.mjs sign-in devices` and
  `node /app/entrypoint.mjs sign-in allow <id>`
- installed with the app: `aboard-server sign-in devices`, then `aboard-server sign-in allow <id>`

## Connecting a machine

A computer of yours can connect to the server and hold tasks for it. The server never has to reach your computer.

The computer that runs the desktop app joins by itself once the app signs in to the server
([In the desktop app](#in-the-desktop-app)). On any other:

1. Open the server's address, sign in, and click **Add machine** in **Settings → Cortex**.
2. Paste the line it shows in a terminal on the machine, or over SSH. It installs the runner and connects it, with a code
   that works once, for ten minutes. [More about it](fleet.md#a-machine-that-connects-by-itself), and what to do with
   [a machine you wiped](fleet.md#a-machine-you-wiped-or-reinstalled).
3. In **Settings → Providers**, switch on the agents your machines should use, such as Claude Code. Until one is
   on, Sail starts nothing.
4. In **Settings → Projects**, set up your projects on the machine ([how](fleet.md#projects)), and sign its agents in:
   **Settings → Cortex** says what is missing.

With several boards on the server, a machine you connect once works for all of them
([Several boards](boards.md#machines)).

## Choosing where a task runs

Every task on the server needs one of your machines. Pick it under **Run on** in the task, for all of an epic's tasks
under **Run on** in the epic, or for a whole project under **Settings → Projects → Runs on**. The
task's own choice wins, then its epic's, then its project's. An agent can set it too, when you tell it which machine or machines.

Choose **Any machine** when you don't mind which one runs it. As the task starts, the server picks a machine that is
ready and has room. It prefers one that is always on to a laptop that is often asleep, then the one with the most free
slots, then the least busy one. It skips a machine whose processor or memory is nearly full. Until then the chip says
**Any machine**, and the hand-off window shows which machine it would go to now. Once it goes, the chip says
**Going to devbox** and why, and the task's Logbook keeps each pick. Once it has started, the task stays where it is.

Choose **Several machines…** to say which ones it may pick, for a task, an epic or a project:

- **Only these**: the machines you tick, and no other. The card says "engine or bridge".
- **Any except these**: every machine but the ones you tick, one you connect later included. The card says "Any but laptop".

When none of them can take the task, it waits and says why for each. It never goes to a machine you left out, but you can
move it there yourself. To keep a laptop out of **Any machine** everywhere, set its **Takes new work** to
[Only tasks I pick it for](fleet.md#its-settings) instead.

- With one machine connected there is nothing to choose: projects run there, and stay there when you connect a second one.
- **Choose a machine** on a task means it has none and its project has no default, because none is connected or there are several. It stays in
  Planned until you pick one.
- **Waiting for laptop** means the machine can't take the task now, and the task says why. It may be offline, need an
  update, lack the project or have no agent that works there, or no provider may be switched on. The task starts there
  once that is sorted. It never goes to another machine by itself.
- **Waiting for a machine** means the task is on Any machine and none can take it now. Hover the chip to see why for each
  machine. It goes as soon as one can.
- You can change the machine as often as you like until the task starts. After that,
  [reassign it](fleet.md#reassigning-a-task). The task is always on the server, so you can edit it while its machine is
  off.

Turn on **Start planned tasks** in Sail's settings and flag a task for Sail, and it starts on its machine by itself, once
you have [approved it](#approving-tasks).
**Agents at once**, in the machine's settings under **Settings → Cortex**, is how many Sail runs there
together: ten on a big desktop, say, and two on a small server. Tasks past that stay on the server until there is room.

## GitHub

A server in the cloud reads pull requests and merges them through a GitHub App of its own, which you make in one step. It
never uses your password or a token of yours.

On your own computer you don't need an app: until you connect one, the board uses the GitHub CLI (`gh`) you're signed in
with there, and the token `gh` keeps for you. **Settings → Source control & issues → GitHub** says **Using gh as** and your account.
If `gh` is missing or signed out, it shows the command to run. What the board merges or posts then shows as you. To have it
show as an app instead, click **Connect an app** and follow the same steps; the desktop app opens them in your browser.
Disconnect the app and the board goes back to `gh`.

1. Open **Settings → Source control & issues → GitHub** and click **Connect GitHub**, then **Continue to GitHub**. GitHub asks you to confirm a new private app on
   your account, with the permissions the board uses: pull requests, code, checks, Actions and issues.
2. GitHub then asks where to install it. Choose the repositories your projects are in, or all of them.
3. You're back in Settings, which lists each project's repository. **Not installed** means the app can't reach it: click
   **Install** beside it. **Read only** means it can read but not merge there.
4. GitHub makes the app without a picture, so its comments show a blank one. Under **Add the logo**, click
   **Download logo**, then **Open app's page**, and upload the file there under **Display information**.

Every board on the server uses the one app, and each reaches only its own projects' repositories. **Disconnect** forgets it
for all of them; the app stays on GitHub until you delete it there.

- **Merging from your phone.** **Merge** on a pull request merges it on the server, even while one of your machines runs
  the task. If something is still at work on it (an agent, a Sail run), the board says what first, and the button reads
  **Merge anyway**.
- **Who it shows as.** What the server merges or posts shows as the app (`<name>[bot]`), or as you while it uses `gh`.
  What your machines do shows as their own GitHub login, as before. A branch rule that only lets certain people merge
  needs the app added to it.
- **A stuck pull request**, one that conflicts or fails its checks, is flagged. The server can merge but can't fix code,
  so its row under **Now** in the task panel offers **Hand to laptop**: one of your machines then works on it. It never does that by itself.

## Sail on your machines

The server runs no agent, command or script itself. [Sail](sail.md) works on your machines:

- **What belongs to a task** runs on the task's machine.
- **Orchestrate, your custom automations and the review of other people's pull requests** run on the project's machine, the
  one under **Runs on** in its settings. Each automation's page has a **Runs on** section with the machine for each project. You can pick
  another there for Orchestrate in a project, and for a custom automation that runs on a schedule.
- **Any machine** and **Several machines…** work here too, for the project or on the automation's page: each run goes to
  whichever machine you allow has room then, and the page shows which one that would be now. Each run in the history names the machine it ran on.
- **Choose a machine** means the project has none, and nothing runs until you pick one. With one machine connected, that one is used. A project without a repository,
  such as General, can't have one.
- **Waiting for laptop** means the machine is off or can't take the work. It is done once when the machine is back, however many
  times it was missed, and no other machine does it meanwhile. On Any machine or several, it waits only until one of them can take it.
- **Its folder is on laptop, which this automation isn't allowed to run on** means the project is a folder on a machine you left
  out under **Several machines…**. Nothing runs there until you allow that machine, or switch the automation off for the project.
- **Schedules go by the board's time zone**, whichever machine runs them.
- **Other people's pull requests** are read and answered by the server's GitHub App, so it has to be installed on the
  repository. The review itself runs on the machine. The ones that need you show under **Needs you** on the server.
- **Run it now** on a script and Orchestrate's **Run now** work from the server too, and run on the machine.

A command or script you switch on here runs on your machine as you, with no second question there.

### Automations an agent writes

Ask an agent for an automation and it saves one on the server, switched off. It runs nothing until you say yes:

1. Open **Settings → Automations**. It is under **Needs you**, with who wrote it.
2. Click **Review** and read all of it: when it runs, its whole script or prompt, and on which machine.
3. Click **Switch on**. If it was changed while you were reading, you are asked to read it again.

Through an assistant connected as your own connector you can also say yes out loud, after it has told you what the automation
does. Its page then says so, with the date. An agent's change to an automation you already have waits in the same way, and
the automation goes on as it was until you accept it. A yes to a draft doesn't switch an automation back on that you
switched off. You do that in **Settings → Automations**, where you pick its projects, or with `aboard sail set <name> on`, which
asks for a yes on the board.

## Approving tasks

A task you add yourself, signed in, is ready to start, and so is one an agent on the computer the server runs on adds
when you sign in as `local`. One that an agent on another machine, an import or an automation added waits for your
approval, however it is flagged, so nothing that came in by itself runs on your machines before you have read it, unless
you [trust the machine](#trusting-a-machine).

- The task's **Sail** section says **Needs approval** and where the task came from. To see all of them, turn on **Needs
  approval** under **Show** in the board's filters.
- To approve one, do what you would to have it done: turn **Sail** on for it, move it to **Planned**, or start it with
  **New T3 Code thread** in its hand-off menu, which approves and starts it in one go. There is no separate Approve button.
- What you approve is the task as you see it. If an agent changes it while you have it open, a start is refused, so you
  can read the change first; Sail turns on or the card moves all the same, and the task keeps waiting, which its Sail
  section says.
- Sail turned on by an agent approves nothing, and neither does a move an agent made. It asks you: see
  [several at once](#saying-yes-to-several-at-once).
- Only you start a thread on a task. An agent with a credential can't, even on a task you approved.
- Only you change the board's settings, Sail, the machines and a project's settings. An agent can read them.
- If an agent changes the title, description, plan, project, target branch or machine before the task starts, it needs your approval again.
  Your own changes keep it, and once work has started nothing takes it back.

Tasks that were on the server before it had approvals count as approved.

### Saying yes to several at once

Tell your agent in chat which tasks Sail may start. It turns Sail on for them, and the board asks you once for all of
them: a notification, and one row at the top of **Needs attention**, on your computer or your phone. Both open **Start these tasks?**.

- Each task is ticked, with where it came from, the machine it runs on, and when it [checks with you](using-the-board.md#check-with-me). Click a title to read the
  task first.
- **Start 19 tasks** says yes to the ticked ones as you see them there. Sail then starts them as it has room, if
  [Start planned tasks](sail.md#start-planned-tasks) is on for them.
- A task that changes while the window is open is marked **Changed** and loses its tick, so read it again before you tick it.
- What you untick stays in the list. **Don't start these** turns Sail off for the ticked ones.

Only tasks in **Planned** are listed. The list also has tasks you said yes to that an agent changed since. An agent can't say yes for you, whatever
it tells the board, unless you [let it pass yours on](#saying-yes-in-a-chat).

### Saying yes in a chat

To say "yes, start those" to an agent and have nothing left to click, switch on **Agents here can pass on your yes** for its
machine in **Settings → Cortex**. It is off for every machine until you do. A chat that was already open gets it once its app
connects to the board again, so start a new one if the agent says it can't.

- The agent tells you which tasks, where each came from and which may merge by themselves, and records your yes to them. Sail
  then starts the ones that are planned and flagged for it.
- What it approves is the task it read to you. One that changed since is refused, and it asks you about that one again.
- It works for settings too: "switch auto-review on" is done at once, through [the command line](command-line.md#agents). What
  can't be undone, runs a program or decides what every agent does, such as deleting a project or changing a skill, still waits for your click.
- You get a notification each time, with the tasks or the setting, the agent and the machine. The task's Logbook says it too.
- To take back a setting, set it as it was: `aboard history <id>`, which the notification starts with, shows
  what it was in full. The notification has both values too, a long one cut.
- To take back a task, go by where it is. The notification says it too, and for several tasks it opens a list of them all:
  - **Not started:** turn **Sail** off for it.
  - **In Progress or Review:** turn **Sail** off, move it back to **Backlog**, then stop any thread or session still at work on it.
    Turning Sail off isn't enough here: Sail still reviews, fixes and merges the pull request of a task that has started. It leaves
    one in Backlog alone.

> [!WARNING]
> The board can't check that you said yes: it has the agent's word, and an agent can be misled by something it reads. It also
> can't tell your own chat from a thread Sail started on that machine, so both can do it. Switch it on where you accept that.

Switching it off stops new approvals and keeps the ones you have. It belongs to the machine's credential, so joining the machine
again switches it off. An [app you connected](connect-an-app.md) can always pass on your yes.

### Trusting a machine

Each machine in **Settings → Cortex** has a setting for the **Tasks its agents create**:

- **Wait for me**, the default: they wait for your approval, as above.
- **Go to Backlog**: they are approved, but land in **Backlog**. Nothing starts until you move one to **Planned** and it is
  flagged for Sail, or start it yourself; no agent can move it there, the machine's own or another's, unless you
  [said yes to it in a chat](#saying-yes-in-a-chat), and nothing starts
  on it before then even if an agent moves it on to In progress or Review. Its pull request isn't merged by the board either:
  turn on **Sail may start it** for the task to allow that.
- **Can start by themselves**: they are approved and land where they would. Sail starts one once it is flagged, which an agent does only
  when you told it to. You are asked before you give a machine this.

The computer the server runs on, when you sign in as `local`, is always trusted: its agents act for you. Trust belongs to
the machine's credential, not its name: revoking the credential in **Settings → Sign-in & devices**, or joining the machine again,
puts it back to **Wait for me**, as does removing it. Lowering a machine's trust, or revoking its credential, sends the tasks its trust approved back to
waiting for you if they haven't started.

## Backups

There are two, and you can have both. A **bucket** has the whole server, to within seconds, and an empty server starts again
from it. A **GitHub repository** has every board as files with a history, every hour, to bring back one task or a whole board.
**Settings → Backups** shows how both are doing, and warns when you have neither.

### The bucket

With a bucket set, the server copies every change to it within seconds, using [Litestream](https://litestream.io), which is
in the image, and the images pasted into tasks beside it. `.railway/railway.ts` does this already. Elsewhere add the bucket to `cortex.env`:

| Variable                                                         | Value                                                                                                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `ABOARD_BUCKET`                                                  | The bucket's name                                                                                                                           |
| `ABOARD_BUCKET_ACCESS_KEY_ID`, `ABOARD_BUCKET_SECRET_ACCESS_KEY` | A key that may read, write and delete in it                                                                                                 |
| `ABOARD_BUCKET_ENDPOINT`                                         | The storage's address, such as `https://<account>.r2.cloudflarestorage.com`. Leave it out on AWS                                            |
| `ABOARD_BUCKET_REGION`                                           | Its region, where it has one                                                                                                                |
| `ABOARD_BUCKET_PATH`                                             | The folder in the bucket: `cortex` unless set. The images, the other boards and their list go in folders beside it, such as `cortex-images` |
| `ABOARD_BUCKET_PATH_STYLE`                                       | `true` or `false`: whether the bucket's name goes in the address's path. Set it only if the storage's own guide says so                     |

With none set the server runs without a bucket and says so in its log each time it starts.

The bucket holds every board, the credentials of your devices (as hashes) included, so keep it private. Your variables
aren't in it: keep the cookie secret somewhere safe too.

### Backing up to GitHub

1. Open **Settings → Backups** and click **Connect GitHub…** (**Connect…** beside GitHub when you have a bucket).
2. Click **New repository on GitHub** and make a **private** one, then paste its address and click **Next**. A repository
   another server backs up to works too: every board has its own folder in it.
3. Copy the key, click **Add a deploy key on GitHub**, paste it and tick **Allow write access**.
4. Click **Back up now**. If the key can't write there yet, the window says why.

The server then backs up every board each hour if something changed. The key opens that repository only, and deleting it on
GitHub cuts the server off. **Restore…** in the same place brings back tasks or a whole board from any backup
([Restore](configuration.md#restore)). Devices aren't in this backup, so add them again on a new server.

**Replace the key…**, in GitHub's **⋯** menu, makes a new key. You need it if you change the cookie secret, which the key is encrypted with.

**Disconnect…** stops the backup, and what is on GitHub stays. If the server still has backups that never got there, it keeps
them in `unpushed-backups` in its data folder, and a notification says where.

### Bringing your boards back

Start the server with the same variables, an **empty volume** and an image that is **at least as new as the version you had**. After
**Update now** that is newer than the image's tag in your Compose file or on Railway: the update was on the volume you lost. If you
don't know the version, use the newest: `latest`, or if you ran a release candidate, the version of the newest one (`latest` never is one).

The server finds no board there, takes all of them from the bucket
and goes on copying to it. Archived boards come back archived. Pasted images follow in
the background.

If the log says that the data **was last used by a newer version**, the image is too old. Nothing is lost: set a newer tag and start it
again on the same volume.

You can move to another machine like this too, with the version that **Settings → Cortex → Updates** shows on the old one, or a newer
one, as the image's tag. Stop the old server first, since two that write to one folder of a bucket
spoil the backup.

If the bucket can't be read, or the copy of one board in it, the server doesn't start, and its log says which board it is.
It would otherwise begin an empty board in its place.

**From GitHub, without a bucket:**

1. Start a new server and [connect the same repository](#backing-up-to-github), with the new key it shows.
2. It says which boards the repository has. Leave them ticked and click **Bring back**. The empty board a new server starts
   with makes way for them, and the settings and automations saved with them replace any you have made on the new server.
3. Add your devices and machines again, and choose each project's folder. Then resume Sail: it is paused if it was on.

The boards are backed up into new folders from then on. The old ones stay in the repository; delete them on GitHub once you
don't need their history.

### Going back to an earlier time

The bucket keeps the last seven days, to within about half a minute. With Docker Compose, in the
folder with `compose.yaml` and with the time in UTC:

```sh
docker compose stop cortex
docker compose run --rm cortex litestream restore -timestamp 2026-12-14T09:30:00Z -o /data/earlier.sqlite /data/data.sqlite
docker compose run --rm --entrypoint sh cortex -c 'cd /data && rm -rf data.sqlite-wal data.sqlite-shm .data.sqlite-litestream && mv data.sqlite replaced.sqlite && mv earlier.sqlite data.sqlite'
docker compose up -d
```

The board it replaces stays on the volume as `replaced.sqlite`. Delete it once you are sure.

That is the first board. Every other has a folder of its own, which **Copy folder path** in its menu in **Settings → Boards** gives: put it in place of `/data` in
both commands, as in `-o /data/boards/k3f9x2ab/earlier.sqlite /data/boards/k3f9x2ab/data.sqlite` and
`cd /data/boards/k3f9x2ab`.

**A board you deleted** can be brought back the same way for seven days. Use `server.sqlite` in place of `data.sqlite`
everywhere in both commands, with a time before you deleted it. That file is the list of boards, so the server then takes the missing one from
the bucket as it starts.

On Railway, go back to a day instead: pick a backup in the service's **Backups** tab, click **Restore**, then **Deploy** the
change. There are only backups to pick from if the **Daily** schedule was on.

With a backup on Railway, or an earlier `server.sqlite`, the devices are those of that time too: one you revoked since then is
let in again. Look through the list under **Settings → Sign-in & devices** and revoke it once more. Which devices can manage
Cortex is of that time as well, wherever you start the copy: if none you still have can,
[allow one from the server's machine](#who-can-manage-cortex).

## Moving your server

To put your server somewhere else, with every board, device and machine, open **Settings › Cortex › Move server**
on it and choose **Move…**. It goes to either:

- **A machine that has joined it**, running the background service. Nothing to install: its runner starts the server
  there. Pick how you sign in there. On your tailnet, **Tailscale** is picked for you at the machine's tailnet name; run
  `tailscale serve --bg 4319` on that machine first ([Over Tailscale](#over-tailscale)). Otherwise **Passkey** is,
  behind a proxy with https at the address you give.
- **A server you installed** as above, at its address, signed in there as its owner. It has to be empty: no tasks,
  projects or machines yet. You say yes to the move on it.

The images in your tasks are copied first, and you and your agents can keep working. Then every board here is read-only
while the rest is copied, usually for a minute or so. If agents are still at work at that point, the move goes on hold and says
which: your boards stay open, and you press **Try again** once they have finished. The images already copied are kept for
a day. A line at the top of the Cortex page says how far the move is.

Once the new server runs, **Check and finish…** there lists your machines (they follow it by themselves) and, moving to passkeys, a link
that adds your passkey there: passkeys belong to an address. Sign in there and look around, then **Finish the move**, or
**Roll back** to carry on here. Apps you connected by signing in have to connect again at the new address. Once you
roll back, the new server keeps its copy read-only for a week, and only what you signed in with there still opens it:
your devices, apps and passkeys from here no longer do.

A desktop app on another computer stays on the old server's read-only copy until you click **Switch this app to it**, at the
top of its boards. It asks once, then you sign in at the new address. The app on the computer the server left follows by
itself.

A GitHub App you connected moves along. If the board used the `gh` on your computer instead, [connect an app](#github) on
the new server: it has no `gh` of yours.

If the new server doesn't come up, the move waits for it. Five minutes on, **Cancel move** takes the server back here. If
the new one starts later after all, stop it there: this one is your server again.

For a week the old server keeps its copy, read-only, and the new one offers **Move back**. Changes you made on the new
one come back with you.

A server with a bucket stops once to take the move's copy, and its host starts it again: keep `restart: unless-stopped`
in Docker Compose. Railway does this by itself.

## Upgrading

The server brings the board up to date when a new version starts. It can't go back to an older version after that, so
have a backup. **Update now** keeps a copy for the way back, but on the same disk and only until the next update.

**Settings → Cortex → Updates** says when a new version is out, with a link to its release notes and an **Update now** button. The button
is the same for a background service, Docker, Railway and any other host that runs the image with a volume. Only a device that can manage Cortex sees it. Cortex asks GitHub at least once a day, and **Check for new versions** there switches that off
([what it asks](configuration.md#network-and-ports)). **Check now** asks at once, for example when you know that a version has just
come out. A version can be installed once all its files are there, mostly some minutes after its release; until then the page says that they aren't.
Nothing is installed by itself.

**Update now** downloads the new version, copies all boards and restarts Cortex, which takes about a minute. If the new version
doesn't start, or a board doesn't open in it, the old version and the boards come back by themselves and the page says why. You can cancel
until it restarts.

- **Background service:** it waits for the runs on its computer to end first. T3 Code threads and terminal sessions aren't waited
  for: they go on, but can't reach the board while it restarts.
  If Updates shows an install line instead of the button, run that line on the computer Cortex runs on. It restarts Cortex
  without waiting for the agents there, so let them finish first.
- **Docker, Railway and other hosts:** the new version goes onto the volume, and the image starts it from there. So the image's tag stays as
  it is, and Updates shows both versions. Your host has to start the container again when it ends: keep `restart: unless-stopped` in
  Docker Compose. Railway does it by itself. Without a volume, or with one in memory (`tmpfs`), there is no button.
  Large boards can take some minutes. `/api/health` answers meanwhile, so a host that checks it, as Railway does, lets the update finish.
  The image does that, so one from before it has to be changed once, as below.

Now and then a version needs a new image, and Updates then says so. You can also change the image whenever you like, which brings the newest
Node and system with it. The newer of the image and the volume runs, so after **Update now** an older tag changes nothing. But
don't set a tag older than one you had set yourself: Cortex won't start on that version's data, and its log says to set
the version you had or a newer one. The same goes for [an empty volume with a bucket](#bringing-your-boards-back).

- **Docker Compose:** `docker compose pull && docker compose up -d`, after changing a tag that names a version.
- **Railway:** **Redeploy** the service, or change the image's tag under **Settings → Source**. Updates links to the service.
  To have Railway do it by itself when a new image comes out, use **Configure Auto Updates** in the same place.

An image from before the button came to hosted servers has to be changed this way once.

To stay on one version, write it in place of `latest`, such as `:1.4.2`. To try a release candidate, write its version.
Updates only offers release candidates while you run one, or in a desktop app that gets Insiders updates.

Connected machines update themselves once Cortex has.
