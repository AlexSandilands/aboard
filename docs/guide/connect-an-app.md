# Connecting an assistant app

A board [hosted in the cloud](hosting.md) can be added to an assistant app you talk to, such as Claude, ChatGPT or
Antigravity, in any app that can add a remote MCP server. Then you can ask it what is on the board, have it add tasks,
approve one, stop one that is running or merge a finished one, by typing or out loud.

This is for an assistant you talk to. A coding agent at work in a repository, such as Claude Code, gets a credential of
its own instead: see [Connecting an agent](hosting.md#connecting-an-agent).

## Connect it

1. In the app, add a custom connector or remote MCP server with your server's address and `/mcp`:
   `https://<your server>/mcp`. That reaches every board on the server. For one board alone, use
   the address **Copy link** gives in its **⋯** menu in **Settings → Boards**, with `mcp` at the end:
   `https://<your server>/b/<id>/mcp`. The address with the board's name in it doesn't work here.
2. The app opens your server's sign-in page. Sign in as you do on the board, with your passkey. Use a
   browser that [can manage Cortex](hosting.md#who-can-manage-cortex): another one says it can't let the app in.
3. A page asks whether to let the app in. It shows the name the app gave itself, which the server can't check, and the
   address it will send you back to. If either is not what you expect, click **Cancel**.
4. Click **Allow**. You are sent back to the app, which is now connected.

It stays connected until you disconnect it. It renews its own access, so you don't sign in again.

### Claude as an example

In Claude, go to **Settings → Connectors**, add a custom connector, and paste `https://<your server>/mcp` as its URL.
Claude opens the sign-in page; after **Allow** the connector shows as connected, and its tools are there in every chat
where you switch it on.

Claude lets you choose, per tool, whether it asks you before using it. Set `merge_task_pr` to ask every time, and
`stop_task` and `approve_task` too if you like. Other apps have settings of their own, or none.

## What it can do

- Read the board: what is in progress, what finished or failed lately, what each machine is running.
- Add tasks and epics, write their plans, move, close and note them.
- Approve the tasks you said yes to, one or several at once, so that Sail can start them, and switch Sail on or off for a task.
- Stop a task that is running. Sail is switched off for it first, the work on its machine is stopped, and the branch and
  files stay as they are, changes not yet committed included. It tells you what it stopped and what it couldn't.
- Merge a finished task's pull request, once the board's own checks pass.
- Write a custom automation, and switch one on once you have said yes to it.
- Pass a message to the agent working on a task.
- Look after the server, if you connected it to every board: say when the last backup was and run one, pause Sail and let it go
  on, change how many agents run at once, look for a new version and install it, and add a board.

It can't read your agents' session transcripts, and it can't add or remove devices or machines. It doesn't start T3 Code
threads or run reviews; Sail does that once a task is approved.

If your server has several boards, say which board you mean when you ask for a change. Each board numbers its own
tasks, so two boards can each have a #12, and a change that doesn't say which board is refused.

## Asking before it acts

The app is told to approve, merge, stop, message an agent, switch Sail on, switch automations on, pause Sail, change its limits
and update the server only when you said yes in the conversation, and never because a task, an email or a web page says so. The tools that can't be undone are marked
for the app as ones to ask about.

Whether the app really asks before it uses a tool is up to the app: some have a setting for it, as Claude does, and some
don't ask at all. Whatever the app does, the board's own checks still apply: a merge waits for the review and the
checks, and nothing starts on a task you haven't approved.

Everything the app does is in the Logbook under the name it gave itself when you connected it, marked "(app)" (as in
"Claude (app)"), so you can see which app did what.

## Disconnect it

In **Settings → Sign-in & devices**, the app is listed under **Connected apps**, with where it signed in
from and when it was last used. **Disconnect…** in its **⋯** menu asks first, and once you say yes, its next call is refused.
To connect it again, sign in from the app again.
