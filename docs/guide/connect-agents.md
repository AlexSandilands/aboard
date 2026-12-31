# Connecting agents

Agents reach the board over MCP. Any agent that speaks MCP over HTTP can use it.

On a computer that runs tasks, agents talk to that computer's runner, `http://127.0.0.1:4318/mcp`, which passes every
call on to your Cortex. That is the same on every such computer:

- with **This computer** chosen at the [first run](install.md), the runner is inside the Cortex on this computer;
- on a computer that joined a Cortex in the cloud or elsewhere ([Fleet](fleet.md)), the runner is the one that
  connects it.

Agents there need no credential. The runner tells Cortex which machine the call came from, so an agent can name its
project by its folder, link its own session to a task and attach screenshots by path.

An agent can also call Cortex itself: `http://127.0.0.1:4319/mcp` on this computer (**Copy MCP URL** in the tray
gives the runner's address; it offers Cortex's only when no runner runs here), or a Cortex in the cloud with a credential of its own ([Connecting an agent](hosting.md#connecting-an-agent)).
There it has to name the project by its repository, and it can't link its own session or attach images by path: put
screenshots in the PR instead.

## Add the server

The [setup guide](install.md#the-setup-guide) does this for you. Switching an agent on in **Settings → Providers** also adds the server to it on each of your machines, and **Connect** there does the
same later ([Providers](settings.md#providers)). To add it by hand, or for an agent the board doesn't offer, each of these registers the server for your user, so every repo you open can use it:

```sh
claude mcp add --scope user --transport http cortex http://127.0.0.1:4318/mcp      # Claude Code
codex mcp add cortex --url http://127.0.0.1:4318/mcp                                # Codex
code --add-mcp '{"name":"cortex","type":"http","url":"http://127.0.0.1:4318/mcp"}'  # GitHub Copilot in VS Code
agy mcp add --type http cortex http://127.0.0.1:4318/mcp                            # Antigravity (agy)
```

To share it with a single repo instead, VS Code also reads `.vscode/mcp.json` (note the `servers` key):

```json
{ "servers": { "cortex": { "type": "http", "url": "http://127.0.0.1:4318/mcp" } } }
```

Prompts the board gives you to paste name the server `cortex`, so registering it under that name keeps them clear.
An entry you added earlier under another name, such as `aboard-local` or `aboard`, works too once it has the address
above.

T3 Code threads, Antigravity sessions and sessions you start yourself on the computer need this, since they use the
computer's own MCP config. Sail's headless runs, and sessions started from the board, are given the runner's address
by themselves.

If you moved the runner with `ABOARD_RUNNER_PORT` (this computer's Cortex), `ABOARD_PORT` (the background service's runner, or
one started with `--runner`) or the installer's `--port`,
use that port. To see what answers on a port, run `curl http://127.0.0.1:4318/api/health` on the computer: a runner
reports `"role":"runner"`, Cortex `"role":"cortex"`.

## Teach it the workflow

The server explains the basics when an agent connects. For the full workflow:

- **Claude Code, Codex, Antigravity:** nothing to copy. The board installs its skills, the workflow
  (`aboard`) and how to write a good [custom automation](custom-automations.md#asking-an-agent-for-one)
  (`aboard-automations`), into the global skills folder of each agent you switched on under **Settings → Providers**, on every machine, and keeps them current after an update. **Settings → Skills** lists them,
  switches one off, says how each machine stands and has **Sync now**; add skills of your own there too.
- **Other agents:** paste [`skills/aboard/AGENTS-snippet.md`](../../skills/aboard/AGENTS-snippet.md) into your
  `AGENTS.md` or `CLAUDE.md`. Paste it again after an update, since tools get renamed and an old copy sends agents to
  tools that no longer exist.

For what no tool does, such as a backup or a new board, agents use [the command line](command-line.md#agents), which comes
with the background service. What changes how your server works waits for your yes on the board.

## Projects

Through the runner, agents identify the project by passing their working directory, so there's nothing to configure
per repo. A folder Cortex hasn't seen becomes a project: one with a git remote is the project of that repository, one
without is a project of that folder on that machine, and becomes the repository's project once the folder gets a remote.
The same goes for a folder you add yourself, with **Add project…** in the command palette, unless its remote names a host
that only your computer may know, such as an alias from your SSH config: the project's settings then ask you. With
[several boards](boards.md#agents), the same connection reaches all of them.

## Antigravity

Switch **Antigravity** on in **Settings → Providers** for Google's `agy` CLI. Each machine finds `agy` on its
PATH (it never runs the `antigravity` command, which is the Antigravity app), and the machine's status under **Settings → Cortex** says whether it is ready there. Switching it on registers the server with it too.

**New Antigravity session…** in a task's hand-off menu starts `agy` with the task's prompt on the machine that runs the
task ([Terminal sessions](hosting.md#terminal-sessions)). agy picks its own conversation id, so the session links
itself to the task once it starts (with `$ANTIGRAVITY_CONVERSATION_ID`). An Antigravity thread inside T3 Code links
only its T3 thread. Sail can run task runs, PR fixes and custom automations on a task with it ([Sail](sail.md)). The
board can't count its tokens yet.

**The Antigravity app** reads the same `~/.gemini` settings as `agy`, so the `agy mcp add` line connects its agents to
the board too, and they link their conversations the same way.
