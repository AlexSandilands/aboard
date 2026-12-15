# Connecting agents

On the computer running the board, its MCP endpoint is `http://127.0.0.1:4317/mcp`. Any agent that speaks MCP over
HTTP can use it. A machine that only runs tasks for your board uses port 4318 instead: see
[On a machine that runs tasks for your board](#on-a-machine-that-runs-tasks-for-your-board).

If you chose **This computer** at the [first run](install.md), the server on this computer is Cortex, on port 4319: use
`http://127.0.0.1:4319/mcp` in the commands below. Its agents need no credential.

For a board on a server in the cloud, each agent needs a credential: see
[Connecting an agent](hosting.md#connecting-an-agent).

## Add the server

Each of these registers the server for your user, so every repo you open can use it:

```sh
claude mcp add --scope user --transport http aboard-local http://127.0.0.1:4317/mcp      # Claude Code
codex mcp add aboard-local --url http://127.0.0.1:4317/mcp                                # Codex
code --add-mcp '{"name":"aboard-local","type":"http","url":"http://127.0.0.1:4317/mcp"}'  # GitHub Copilot in VS Code
agy mcp add --type http aboard-local http://127.0.0.1:4317/mcp                            # Antigravity (agy)
```

To share it with a single repo instead, VS Code also reads `.vscode/mcp.json` (note the `servers` key):

```json
{ "servers": { "aboard-local": { "type": "http", "url": "http://127.0.0.1:4317/mcp" } } }
```

The name `aboard-local` tells this board apart from one in the cloud, which is added as `cortex`
([Connecting an agent](hosting.md#connecting-an-agent)), so an agent with both knows which is which. An entry you
added earlier as `aboard` keeps working; there is no need to change it.

If you've set an [access token](configuration.md#access-token), the agent must send it as a bearer
token.

**Settings → Agents → Providers** shows whether each agent you added has the server (add it first with **Add provider**): a green dot means the CLI
runs and an entry with the board's address is registered, under any name.

## On a machine that runs tasks for your board

Agents on a [connected machine](fleet.md) talk to the server on that machine, so the address depends on what
runs there:

| The machine | Address its agents use |
| --- | --- |
| The computer running the board | `http://127.0.0.1:4317/mcp` |
| Only the runner, installed over SSH or with the pairing-code command | `http://127.0.0.1:4318/mcp` |
| The runner with [the service's local server](fleet.md#a-board-on-a-machine-without-the-app) on | `http://127.0.0.1:4317/mcp`, for both boards' tasks |
| A computer with its own board and [**Let other machines run tasks here**](fleet.md#let-this-machine-run-another-boards-tasks) on | `http://127.0.0.1:4317/mcp`, for both boards' tasks |

A computer with the desktop app needs that switch, not a separately installed runner. Its board passes calls about the
other board's tasks to the runner, so agents there keep the address they have.

On a machine with only the runner, run the [command for your agent](#add-the-server) there with 4318 in place of 4317:

```sh
claude mcp add --scope user --transport http aboard-local http://127.0.0.1:4318/mcp   # Claude Code
```

T3 Code threads, Antigravity sessions and sessions you start yourself on the machine need this, since they use that
machine's own MCP config. Sail's headless runs, and Claude Code and Codex sessions opened from the board, are given
the runner's address by themselves.

If you moved the runner with `ABOARD_PORT` or the installer's `--port`, use that port. To see what answers on a port,
run `curl http://127.0.0.1:4318/api/health` on the machine: a runner reports `"role":"runner"`, a board
`"role":"board"`.

## Teach it the workflow

The server explains the basics when an agent connects. For the full workflow:

- **Claude Code, Codex, Antigravity:** in **Settings → Agents → Providers**, add the agent and turn on **Board
  skills** in its **MCP & skill** part. The board installs two skills into its global skills folder (`~/.claude/skills`,
  `~/.codex/skills` or `~/.gemini/config/skills`, or under the folder `CLAUDE_CONFIG_DIR` or `CODEX_HOME` names when
  you set one): [`skills/aboard`](../../skills/aboard), the workflow, and
  [`skills/aboard-automations`](../../skills/aboard-automations), which teaches the agent how to write a good
  [custom automation](custom-automations.md#asking-an-agent-for-one) when you ask for one. It rewrites them when an
  update changes them, so agents never follow an old workflow. It's off until you turn it on.
- **Other agents:** paste [`skills/aboard/AGENTS-snippet.md`](../../skills/aboard/AGENTS-snippet.md) into
  your `AGENTS.md` or `CLAUDE.md`. **Copy snippet** in the Codex section copies it and, later, says when it
  changed since you copied it: paste it again then, since tools get renamed and an old copy sends agents to
  tools that no longer exist.

The row shows the installed copies' combined state: **Up to date**, **Out of date** (rewritten when the board next
starts), **Edited by you**, or **Not the app's copy** (one you copied in yourself, often an older version). The
board only rewrites a copy that is still exactly what it wrote; any other stays yours until you choose
**Overwrite**, or **Keep mine** to stop syncing it. A skill you edited doesn't stop the other from being updated.
Turning the switch off asks whether to delete the installed copies, and it never touches your other skills.

## Projects

Agents identify the project by passing their working directory, so there's nothing to configure per
repo. A folder the board hasn't seen becomes a new project automatically. With [several boards](boards.md#agents), the
same connection reaches all of them.

## Antigravity

Add **Antigravity** in **Settings → Agents → Providers** for Google's `agy` CLI. The board finds `agy` on your PATH (or
the path you set; it never runs the `antigravity` command, which is the Antigravity app), lists its models in the model
pickers, and installs the board skills for it. It only reads `~/.gemini/config/mcp_config.json` to tell whether the
server is registered: add it with the `agy mcp add` line above.

**New Antigravity session…** in a task's hand-off menu opens `agy` in a terminal with the task's prompt. agy picks its
own conversation id, so the session links itself to the task once it starts (with `$ANTIGRAVITY_CONVERSATION_ID`), and
**Open in terminal** on the card reopens it with `agy --conversation <id>`. On Linux the card shows whether it is still
running; elsewhere its status is unknown. An Antigravity thread inside T3 Code links only its T3 thread. Sail can
run task runs, PR fixes and custom automations on a task with it ([Sail](sail.md)). The board can't count its
tokens yet.

**The Antigravity app** reads the same `~/.gemini` settings as `agy`, so the `agy mcp add` line connects its agents to
the board too, and they link their conversations the same way. The card shows their status as unknown, and **Open in
terminal** tells you to open them in the Antigravity app instead.

**With T3 Code.** T3 Code gives Antigravity a private profile and links your `~/.gemini` skill folders into it each time
it starts Antigravity. If a stray file sits where that link goes (such as an `IntxLNK` placeholder left by Cygwin or
MSYS), T3 Code can't make the link, and its Antigravity threads never see the board skills. The Antigravity provider then
shows **T3 Code's Antigravity can't see your skills**, naming the path. **Repair** deletes only that file, after you
confirm; T3 Code makes the link the next time it starts Antigravity.
