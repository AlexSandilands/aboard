<p align="center">
  <img src="apps/web/public/favicons/a-card.svg" alt="Aboard" width="112" />
</p>

<h1 align="center">Aboard</h1>

<p align="center">
  <strong>Mission control for your coding agents.</strong><br>
  A local kanban board where agents log ideas, write plans, report progress and review<br>
  their own work over MCP, and Sail picks up planned tasks and carries them<br>
  through to a pull request.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20browser-0078D4?style=flat-square" alt="Platform: Windows, Linux or browser" />
  <img src="https://img.shields.io/badge/MCP-server-8B5CF6?style=flat-square" alt="MCP server" />
  <img src="https://img.shields.io/badge/node-24%2B-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node 24+" />
  <img src="https://img.shields.io/badge/electron-44-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 44" />
  <img src="https://img.shields.io/badge/react-19-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React 19" />
  <img src="https://img.shields.io/badge/typescript-6-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 6" />
</p>

<br>

<p align="center">
  <img src=".github/assets/demo.gif" alt="The board updating live: a task's panel slides in and its plan ticks off, dependency lines fan out to the three tasks it blocks, finishing it lets Sail start all three, Sail fixes a PR's failing checks, then a new task gets a Claude Code session from the hand-off menu" width="900" />
</p>

<br>

## Why

Coding agents made it cheap to start work. Keeping track of it is the hard part: five repos, a dozen
agent threads, PRs waiting on checks, ideas you had halfway through something else. All of that ends
up living in your head.

Aboard moves it onto a board, and the agents keep the board up to date themselves:

- **One glance, every project.** A swimlane per repo, columns from **Backlog** to **Done**. You can see
  what's moving, what's stuck and what's waiting on you.
- **Agents do the bookkeeping.** Over MCP they capture ideas, write a plan before they start, tick off
  steps as they go and leave a handover note when they stop. You don't have to update anything.
- **Pick up anything in seconds.** Every task shows its plan, the step it's on, its PRs, ticket and
  agent thread. Resume it yourself, or hand it to a fresh agent with one click.
- **Big work stays in order.** Group tasks into epics and say what blocks what: blocked cards show a lock,
  and hovering a card draws the chain.
- **Sail keeps it moving.** Flag a task and Sail starts it once it's ready, fixes failing checks
  on its PR and reviews it, within limits you set.
- **Problems come to you.** Failing checks, requested changes and blocked steps collect under
  **Needs attention**, so you don't have to go looking.
- **Ideas don't get lost.** Anything worth doing later goes into the Backlog in one call, and the agent
  carries on with what it was doing.

Everything runs on your machine: a local server and a SQLite file, with no account and no cloud unless you
[want one](#host-it).

## Install

Download the desktop app from the [latest release](https://github.com/AlexSandilands/aboard/releases/latest):

| System               | Get                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------ |
| Windows              | `Aboard-Setup-<version>.exe`. It installs for your user only, no admin rights needed |
| Arch Linux           | One script adds the signed pacman repo and installs the app (below)                  |
| Debian, Ubuntu, Mint | `aboard_<version>_amd64.deb`: `sudo apt install ./aboard_<version>_amd64.deb`        |
| Fedora, openSUSE     | `aboard-<version>.x86_64.rpm`: `sudo dnf install ./aboard-<version>.x86_64.rpm`      |
| Any other Linux      | `Aboard-<version>-x86_64.AppImage`: `chmod +x` it and run it                         |

The first time it opens, the app asks where the server runs: on **this computer** (the default, nothing to set up), in
**the cloud**, or **somewhere else** you already run it. On a machine without a desktop, `aboard-server setup` asks the
same at the terminal. [Installing and the first run](docs/guide/install.md).

### Arch Linux

The board has its own signed pacman repo. One script adds it and installs the package:

```sh
curl -fsSLO https://github.com/AlexSandilands/aboard/releases/download/pacman/install-arch.sh
sudo bash install-arch.sh
```

Updates then come with your normal `pacman -Syu`. [What the script does, and how to set up the repo
yourself](docs/guide/arch-linux.md).

The Windows installer and the AppImage update themselves: the app downloads a new version in the background and
installs it when you click **Restart to update**. The other packages tell you when a new version is out
([updating](docs/guide/settings.md#updating-the-desktop-app)). After an update, the app shows what's new since the
version you had. To try versions before they're released, turn on **Get Insiders updates** in Settings → Desktop
app, or on Arch install the `aboard-insiders` package.

The Windows installer isn't code-signed yet, so SmartScreen warns the first time you run it: **More info → Run
anyway**.

## Run from source

You need [Node 24+](https://nodejs.org) and [pnpm](https://pnpm.io).

```sh
git clone <repository-url> aboard
cd aboard
pnpm install
```

Then pick one:

```sh
pnpm start              # in the browser: http://127.0.0.1:4317
pnpm desktop:package    # the Windows app: apps/desktop/release/Aboard-Setup-<version>.exe
```

The desktop app keeps the board running in the tray, so agents can reach it with no terminal open.

## Host it

To keep a board in reach while your computer is off, run it as a server: on Railway, or on any machine with Docker. It is
optional, and does [less than the app](docs/guide/hosting.md) so far.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/aboard-cortex)

The [hosting guide](docs/guide/hosting.md) covers sign-in, backups, Docker Compose, Tailscale and Caddy.

## Connect an agent

Add the MCP server once for your user (Claude Code shown; [other agents](docs/guide/connect-agents.md)):

```sh
claude mcp add --scope user --transport http aboard-local http://127.0.0.1:4317/mcp
```

If you chose **This computer** at the [first run](docs/guide/install.md), the server is on port 4319:
`http://127.0.0.1:4319/mcp`.

Then teach it the workflow: in **Settings → Agents → Providers**, add Claude Code, Codex or Antigravity and turn
on **Board skills**. The board installs [`skills/aboard`](skills/aboard) (and [`skills/aboard-automations`](skills/aboard-automations),
for writing custom automations) into that agent's skills folder and keeps them updated
with the app, without overwriting a copy you edited. Other agents: copy the
[`AGENTS-snippet.md`](skills/aboard/AGENTS-snippet.md) into your `AGENTS.md` (Settings has a Copy button that
tells you when it changes). Agents identify the project by their working directory, so there's nothing to set up
per repo.

## Learn more

| Guide                                                       | What's in it                                                           |
| ----------------------------------------------------------- | ---------------------------------------------------------------------- |
| [Using the board](docs/guide/using-the-board.md)            | Plans, closing and deleting tasks, links, labels, layout, shortcuts    |
| [Several boards](docs/guide/boards.md)                      | A board of its own for personal things or another job                  |
| [Settings](docs/guide/settings.md)                          | The settings page: its groups, sections and shortcuts                  |
| [Templates](docs/guide/templates.md)                        | Bug, Spike, Feature and your own starting points for new tasks         |
| [Recurring tasks](docs/guide/recurring-tasks.md)            | Tasks made from a template on a schedule                               |
| [Digest of what changed](docs/guide/digest.md)              | A daily summary of the board, plain or written by an agent             |
| [Custom automations](docs/guide/custom-automations.md)      | Your own Sail triggers and actions: an agent or a command              |
| [Importing issues](docs/guide/importing-issues.md)          | Create a task from a ticket, GitHub issue or milestone URL             |
| [Connecting agents](docs/guide/connect-agents.md)           | MCP setup for Claude Code, Codex, VS Code and Antigravity              |
| [Connecting an assistant app](docs/guide/connect-an-app.md) | Claude, ChatGPT or another app you talk to, on a board in the cloud    |
| [Local review](docs/guide/local-review.md)                  | Have agents' work reviewed on the board before they open a PR          |
| [Sail](docs/guide/sail.md)                                  | Let the board act on its own: switch automations on, set limits, pause |
| [Fleet](docs/guide/fleet.md)                                | Add a server or second computer over SSH or by a pairing code          |
| [Hosting](docs/guide/hosting.md)                            | The board as a server: Railway or Docker, backups, upgrading           |
| [T3 Code](docs/guide/t3-code.md)                            | Thread links, live thread status, starting threads from a task         |
| [Configuration](docs/guide/configuration.md)                | Data folder, ports, access token, the desktop app's tray               |
| [Notifications](docs/guide/notifications.md)                | The inbox, pop-ups, the taskbar badge and what you're told about       |
| [Stats](docs/guide/stats.md)                                | Weekly charts of tasks, cycle time, reviews, PRs and Sail              |
| [Contributing](CONTRIBUTING.md)                             | Developing, checks, and where the design docs are                      |

<br>

<p align="center">
  <sub>UI components and design tokens adapted from <a href="https://github.com/pingdotgg/t3code">T3 Code</a> under the MIT license. See <a href="NOTICE">NOTICE</a>.</sub>
</p>
