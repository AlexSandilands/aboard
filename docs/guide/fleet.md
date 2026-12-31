# Your Fleet

The board runs its tasks on your computers: this one, a server, a second desktop. Together they are your **Fleet**. On
each machine in it runs a small background program called the **runner**, which runs a task's agents there. You manage
them in **Settings → Cortex**.

This computer's runner is part of the board you run here, so it is in your Fleet from the start. Another machine needs
Linux (x64 or arm64) or macOS (Apple silicon), with `curl` and `tar`. Nothing else has to be installed first: the runner
brings its own Node.

## Add a machine

A machine always connects to the board, never the other way round, so it works from anywhere: a board
[in the cloud](hosting.md), a laptop that comes and goes, a computer behind a router.

1. Click **Add machine**. The window shows one line, with a code for the machine in it.
2. Paste the line in a terminal on the machine, or over SSH. It installs the runner as a background service and connects
   it.

The board is then added to the agents on that machine, for each one you have switched on in
[Settings → Providers](settings.md#providers): its MCP server and its skills. An entry you made there yourself is kept.

The window then says which machine has joined. Not the one you meant? Click **Remove** there.

You can paste it on a machine that has the runner already: it connects that one and ends nothing that runs on it. A runner
older than the board then [updates](#version-and-updates) once its runs have finished. One from before 0.17 has to update
before it can connect, so with runs going on there, the line asks you to paste it again later. When a machine can't join, because it runs its own board or works for another server, the line says so, says
how to end that, and installs nothing. A machine that already works for this server, at another of its addresses or for
another of its boards, needs no code: the line says so, or starts its runner if none is running there. If something fails
before the code is used, put it right and paste the same line again; the line says when you need a new code.

**Already installed?** in the window has a shorter command, for a machine with the runner:

```sh
aboard-server connect https://<the board's address> K7P4-9QXM
```

It also has the code by itself, for a command that asks for it, such as `aboard-server setup`.

**In the desktop app**, showing a board that runs elsewhere, the page asks **Run agents on this computer too?** at the top:
click **Use this computer**, and the app asks you before this computer joins. A computer works for one Cortex at a time.
If this one already works for another, the line names it and has the command that ends that. The computer then works while the app
is open; on a Mac or Linux, you can [keep it connected when the app is closed](install.md#keep-this-computer-connected) too.

## A machine that connects by itself

Every machine connects this way. It opens the connection, and opens it again by itself after a restart or a lost
network.

- The code works once, for ten minutes. **New code** gives you another, which cancels the last. Closing the window
  cancels it too, so keep it open until the machine has joined.
- To type the code yourself, leave it out of `aboard-server connect`: the command asks for it.
- `aboard-server connect status` says how the connection is, and `aboard-server connect stop` ends it. To cut a machine
  off from the board's side, remove it from the Fleet.
- `aboard-server share-sessions off` keeps the transcripts of the machine's agent sessions on it, whatever the board's
  **Share session history** switch says; `on` shares them again.
- A script can make a credential itself instead: **Make a credential by hand** on the Sign-in & devices page, then pipe it into
  `aboard-server connect <the board's address>`. A board on your own computer has that page once other computers can
  [reach it](#when-the-board-is-on-your-own-computer).

**A machine that joins again**, with the runner still installed, keeps its name, its prefix and its tasks.

### When the board is on your own computer

It listens only there, so machines elsewhere can't connect until you change that. The window says so, and never changes
it for you. There are two ways:

- **Over Tailscale:** start the board with `ABOARD_CORTEX_BIND=private`, however you start it (the app, `aboard-server
--cortex` or the [background service](#a-board-on-a-machine-without-the-app)). Other computers can then connect as machines and
  do nothing else: the page and the API stay closed to them.
- **Over https:** put a proxy in front of the board, and enter its address in Add machine's address field, which the line then
  uses. Have it forward only these paths, under the board's address on a server with several boards, such as
  `/b/k3f9x2ab/fleet/join` (the window names them, and `*` is anything):
  - `/fleet/connect` and `/fleet/join`, where a machine connects and joins
  - `/api/commands/files*` and `/api/commands/*/file`, for the board files that agents there import and export

  The proxy must send `X-Forwarded-For`, as Caddy and Tailscale do by themselves. Without it the board takes whoever comes
  through the proxy for somebody at your computer. It must also pass WebSockets on, or a machine joins and never connects,
  and let requests of 4 MB through. For nginx, the `map` goes beside the `server` block and the rest inside it, with your
  board's own port:

  ```nginx
  map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
  }

  location ~ ^(/b/[^/]+)?/(fleet/(connect|join)|api/commands/(files(/.*)?|[^/]+/file))$ {
    proxy_pass http://127.0.0.1:4319;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $remote_addr;
    client_max_body_size 5m;
  }
  location / {
    return 404;
  }
  ```

  Leave `ABOARD_PROXY` unset: it is for a [server you host](hosting.md#another-proxy), where people sign in.

Plain `http` is refused on an ordinary home network, since the machine's credential would travel in the open.

### A machine you wiped or reinstalled

The board sees a new machine and calls it "engine 2", beside the old "engine". To give it the old one's place, click
**Replace the old engine** in the window, or later **Replace the old one…** in the machine's status. You can do so once the board has heard nothing
from the old one for five minutes.

|                         |                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| It gets                 | The name, prefix, note and settings, and the tasks                                                                                               |
| Tasks that were started | Go on there from what was last pushed, once their project is set up. Sail is off and each is flagged for you. Work that was never pushed is lost |
| You set up again        | Each project's folder, the agents' logins and T3 Code                                                                                            |

Replace a machine only when its old install is gone. If it is another computer that happens to have the same name, keep
both.

## The Cortex page

**Settings → Cortex** shows Cortex and every machine connected to it. Pick Cortex or a machine, and its settings show
below. Browsers and phones aren't here: they are under **Sign-in & devices**.

- **Map** has Cortex in the middle, saying where it runs, with its machines around it. Drag to move around, and scroll over
  the map to zoom. With many machines each is a light, which becomes a box as you zoom in.
- **The expand button** on the map opens it at the size of the Settings window. Pick a machine there and its settings open
  beside the map. **Escape** closes the settings first, then the large map.
- **List** has the same machines in a column. The page remembers which you chose on each device; a phone gets the
  list, and its **Map** button opens the large map.
- **From nine machines** there is a search (name, note or system) and filters: **Working**, **Needs attention** and
  **Offline**. On the map the others dim; the funnel takes them off it instead.

Under each machine's name is how it is:

| It says                                   | What it means                                                                                                                                                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ready                                     | Connected, with everything it needs                                                                                                                                     |
| 2 agents running                          | At work: every agent there, whether Sail or you started it, in T3 Code, in a terminal or in the background |
| What is wrong, or "3 things to fix"       | It needs something from you: pick it to see [what](#what-needs-fixing)                                                                                                  |
| No new work                               | You set [Takes new work](#its-settings) to No                                                                                                                           |
| Offline                                   | It isn't connected right now. It connects again by itself, and **Try now** tries at once. After five minutes its tasks [need you](#when-a-machine-disconnects)            |
| Needs an update                           | It runs a version the board can't talk to. Nothing is exchanged until it has [updated](#version-and-updates)                                                             |
| Access revoked                            | It no longer works for this board. **Add it again…** gives you the command to run on it                                                                                 |

### Its settings

- **Name** is yours to change.
- **Colour** marks the machine's tasks on the board, and its Sail runs and usage. Each machine gets one of its own when you add
  it; click its letter to pick another. Two machines can have the same one.
- **Note** says what the machine is good for, such as "strong GPU". It shows where you pick a machine, and agents can read
  it. It doesn't change where anything runs.
- **Takes new work** counts for every board. Which machine a project's tasks run on is the project's own
  [Runs on](#choosing-where-a-task-runs).
  - **Yes**: it takes whatever comes.
  - **Only tasks I pick it for**: good for a laptop. **Any machine** leaves it out, and it still takes the tasks you choose it for.
  - **No**: it finishes what it has and then rests.
- **Agents at once** is the number from **Settings → Agent controls**, until you change it here for this machine only. It
  shows once you have two machines.
- **Tasks its agents create**: whether they wait for you, go to Backlog, or can start by themselves
  ([trusting a machine](hosting.md#trusting-a-machine)).
- **Agents here can pass on your yes** lets you approve tasks by telling an agent on this machine to start them, and change a setting
  by telling it to. It is off until you switch it on; read [what it can't check](hosting.md#saying-yes-in-a-chat) first.
- **Share session history** lets agents on your other machines read past sessions here.
- **Can manage Cortex** lets the desktop app on this machine change the server
  ([who can](hosting.md#who-can-manage-cortex)). It shows only where you're signed in with the app, and never applies to the
  machine's agents.

**On this machine** says which agents are signed in there, how many projects are set up and whether T3 Code is connected,
and takes you to where each is set.

### Projects

A task runs on a machine in **that project's folder on the machine**, which you choose. The machine never clones a
project by itself. Open **Settings → Projects** and pick the project: a project with a git repository has a row for each
machine, **Folder on <machine>**, with its folder there or **Not set up**. **Set up…** offers two ways:

- **Use a folder** that is already a clone of the project there. Type its path (`~/code/app` works); the machine
  checks it as you type, and suggests the clones of the same repository it finds in its home folder. On a Mac it doesn't look in Desktop, Documents, Downloads,
  Movies, Music, Pictures or Public; type the path of a clone in there. It has to be
  the main checkout (not a worktree), outside the runner's own folder, with `origin` pointing at the same repository.
- **Clone into a folder** you name, new or empty, over the URL you pick. The one that pushes already work over on
  that machine is listed first. The row shows the clone's progress, and the project is set up when it finishes.

Agents work in worktrees made from that folder, and a custom automation's command or script runs in the folder itself,
so it is the same project you open there in T3 Code or a terminal. **Use another folder…** moves the project, once the
machine holds none of its tasks. A project
with no repository needs no folder: it is a folder on one machine already.

Until a project is set up on a machine, its tasks can't run there: the board says so and points you here. If the folder
is later moved or deleted, the row says **Folder missing**; set it up again.

### What needs fixing

A machine's **Status** is one line that says how it is, then only what needs you, each with its fix. A button beside it
shows the checks that passed, and **Check now** checks again.

- **Agents that run by themselves** (Sail and automations) need the machine's own logins, not this computer's: `claude`
  and `codex`, `gh` for pull requests, and `git push`. Once the machine has a project, `git push` is checked for each
  project with a dry run to the URL its checkout pushes to: an `https` remote needs a credential helper there
  (`gh auth setup-git`) even when an SSH key works.
- **T3 Code threads** need T3 Code running on the machine and connected to it ([below](#t3-code-on-the-machine)), and one
  agent there with [board access](settings.md#providers). Where they can't start on a machine that is otherwise ready, its
  Status says so and why. Work that Sail starts there runs without a thread until then.
- **Terminal sessions** need `tmux` and each CLI you use there.

Only the providers something would run there are checked: one you added but don't use there (hidden from the hand-off
menu and not used by any automation) is left out.

What there is to do about a problem depends on what it needs:

- **A button** (**Install Codex**, **Fix it**) runs the usual command on the machine and checks again. It is offered only
  for commands that need no password, browser or `sudo`: Homebrew installs, installing a CLI with npm or Google's
  installer for `agy`, and `gh auth setup-git` once `gh` is logged in there. If it fails, its output shows under the
  problem.
- **Let Claude Code try** has Claude Code on the machine try what the button can't, without `sudo` (installing into your
  home folder, say), with a small budget, then checks again. It is offered only where Claude Code is logged in on the
  machine and becoming root there asks for a password: where `sudo` or `doas` works without one (for any command), or
  your user is in the `docker` group, an agent could run anything as root, so the board doesn't offer it. On Linux
  it also needs `setpriv` (part of util-linux), which starts the agent so that `sudo` can't work for it at all.
- **A command to copy** is for you to run on the machine, such as `sudo pacman -S tmux`. Logins that open a browser or ask
  for a password (`claude`, `codex login`, `gh auth login`) and anything that needs `sudo` stay yours: the board checks
  again within a minute, or now with **Check now**.

**Stop** ends a fix that is still running.

### What each project needs there

A project can need more than the machine's own tools: a pnpm or Node version, a Rust toolchain. Each project has a
**checklist** of those, under Settings › Projects › **Checks**.

- **The first time you set a project up on a machine**, an agent on that machine reads its folder of the project once
  (`package.json`, lockfiles, version files, CI workflows, `AGENTS.md`) and proposes checks, such as "pnpm 11:
  `pnpm --version` prints 11 or later". The page says which machine's folder it read, and when.
  They show dashed, marked **Proposed**, with the exact program, what it must print and the fix. **Nothing runs until
  you accept it.** **Accept**, **Edit** or **Discard** each one, or **Add a check** of your own.
- **The board runs the accepted checks** on every machine the project is set up on, every 10 minutes, whenever you
  save, and on a machine's **Check now**. A check only asks a tool on that machine's PATH for its version
  (`pnpm --version`, `go version`) or a package manager for one setting (`npm config get prefix`), run without a shell:
  it never installs anything (not even the pnpm a project pins) and never runs the project's code. Each check shows a
  badge per machine.
- **On the Cortex page**, a machine's **Projects** line says how many of its projects' checks fail, and takes you to them.
- **Propose again** has an agent read the repository again, on a connected machine where the project is set up. When
  the project's lockfiles, version files or CI workflows change in a machine's folder, the page says the checklist may
  be out of date; it never changes by itself. Proposing again keeps the checks you accepted and replaces only the
  proposals.
- **A verify step.** The agent also looks for the one command that proves a branch builds and its tests pass, and
  installs what the project needs first (a script that CI runs, a `make` target that installs and then tests), and
  suggests it as a small file, with **Copy file** and the path to commit it at
  in your repository. Nothing writes it there for you. Once it is committed, the page shows it instead; after a base
  merge, a PR keeps its review verdict only if that command passes on the merged branch
  ([Review PRs](sail.md#review-prs)). It runs there in a fresh copy of the branch with nothing installed, so the
  command must install what it needs: `pnpm check` on its own would fail every time, while a script that runs
  `pnpm install --frozen-lockfile` and then `pnpm check` works. When the repository has no such command, the agent
  suggests none; add a script that does both and commit the file yourself. Name that script in the file itself
  (`["sh", "scripts/verify.sh"]`, not `["pnpm", "verify"]`): a pull request that edits a script the file names gets a
  new review rather than vouching for itself with its own version ([Review PRs](sail.md#review-prs)). The page shows its last run: on which machine and PR, whether it passed, and
  the end of its output when it failed.
- The agent's run uses the Light tier (Settings › Models),
  and its cost shows in Usage. Turn the checklist off with its switch to stop the checks and hide them.

### T3 Code on the machine

T3 Code threads for a task start in the machine's own T3 Code, and open in your T3 Code app when that machine is
connected to it. Run T3 Code on the machine (the desktop app's SSH environment for it counts), then connect it here: pick
the machine on the Cortex page, click **T3 Code** and paste a pairing link. The window has the steps: in the T3
Code desktop app, open Settings → Sharing & access, pick the machine there and create a link that allows
"Operate tasks" (or threads can't be started), then paste it and press **Connect**. On the machine itself,
`t3 auth pairing create --ttl 10m` prints a token that works too. A T3 server the desktop app started over SSH stops
when the app disconnects, and the machine then says T3 Code isn't running; `t3 service install` (or `t3 up`) on the machine
keeps one running. **Not answering** means T3 Code runs there but didn't reply in time; restart it there if that stays.
**Unexpected answer** means it replied with an error or in a way the board doesn't know.

Threads go in the project T3 Code there has for the project's folder, so they sit with the threads you start yourself.
Under each folder you set up in **Settings → Projects**, a line says whether T3 Code there has it: **In T3 Code on
<machine>** (it finds the folder itself, or another clone of the same repository you already opened there), or **Not in
T3 Code** with **Add**, which makes the project in T3 Code for you. Nothing is added without you. Until it is, the
hand-off menu's **New T3 Code thread on <machine>** is off and says why.

### Version and updates

The board keeps each machine on its own version. When the board is updated, it asks the machine to update too, and
the machine does so once its runs have finished. **Update now** doesn't wait, which ends the runs in flight.

- If an update fails, the machine stays on the version it had, its status says why, and **Try again** asks once more.
- A machine that is _newer_ than the board is left alone. Update the board instead.
- A runner you started by hand, not with the install command, can't update itself. Run the install command on it again.
- The runner inside the board on this computer updates when the board does: with the app, or with **Update now** under
  **Settings → Cortex** when the board runs [as a background service](hosting.md#upgrading). If it falls behind, its status
  says so: update the app on that machine.

### Its letter

Each machine has a prefix of one to three letters or digits, which the board takes from its name. It shows in front of
the number of a task that runs there, like **E**182. Tasks that machines of older versions numbered themselves carry it in
their number, like `#E7`.

## Choosing where a task runs

Every task needs one of your machines. With one connected, your projects run there and there is nothing to choose; they stay
there when you connect a second. From then on, pick it under **Run on** in the task, for all of an epic's tasks under **Its tasks
run on** in the epic, or for a whole project under **Settings → Projects → Runs on**. The task's own choice
wins, then its epic's, then its project's. **Any machine** lets the board pick one with room as the task starts,
**Several machines…** lets it pick among the ones you say, and
**No machine** keeps the task on the board until you choose. [Choosing where a task runs](hosting.md#choosing-where-a-task-runs)
says more about these, and about what the waiting marks mean.

- **In the task's panel**, the chip beside its status picks the machine. The menu sorts the machines under **Ready**
  (the project's folder there is shown), **Needs setting up** and **Can't be reached**. Picking one under Needs setting
  up (it has a **Set up…** button) opens **Set up** for that machine first ([Projects](#projects)): once the folder is chosen, or the clone finishes,
  the task is set to run there. Cancel leaves the choice as it was.
- **In the hand-off window** (Start in T3 Code, New Claude Code session), the same choice is the first chip in the strip
  under the message box. It saves onto the task.
- **The pick only says where the task will run.** Change it as often as you like. The task goes to the machine when it
  starts: when Sail's Start planned tasks starts it, or when you start a thread or a session on it from the hand-off
  window. The window first checks that the machine can take it: connected, the project [set up](#projects) there, and
  for a T3 Code thread its T3 Code connected. If the session still can't start, the board takes the task back and tells
  you why.
- **Once a task has started it stays where it started**, until it is finished, you pull it back, or you
  [reassign it](#reassigning-a-task).
- **An agent that starts a task itself takes it to its machine.** When an agent working on a machine moves a task to
  In Progress or Review, the task runs on that machine from then on, unless you had picked another machine for that task.
- **A started task that no machine has** (you dragged its card to In Progress, say) still has the chip. Pick a machine
  there and the task goes to it straight away.

A task set to run on a machine shows the machine's letter in front of its number on the card, outlined: **E**182 starts
on the machine whose prefix is E. The letter is in the [machine's colour](#its-settings).

## Tasks a machine holds

A task that has started on a machine is worked on there. Its card's number carries the machine's letter (**D**182),
filled in with its colour, and
its panel says where it is: **On devbox**.

- **The task stays on the board.** The machine keeps no copy: it gets the task with each piece of work, and an agent
  there reads and changes the task on the board itself. You can edit it as usual, also while the machine is off. Tasks
  an agent there files get the board's numbers, and the Logbook says which machine it was on ("claude-code on devbox").
  While the board restarts, an agent's call waits for it, up to 45 seconds. When the board stays away longer, the agent
  is told so and keeps working on the code.
- **Sail decides, the machine runs.** The board's Sail starts the task's runs, reviews, fixes and merges, and sends each
  to the machine. Its runs show with **on devbox**. The agent works in a worktree there, from what is on GitHub, with the
  machine's own logins. An automation set to T3 Code (or Auto) starts a thread in the machine's own T3 Code, which shows
  in your T3 app like any other, once T3 Code there is connected and has the project, and a CLI there has an MCP server
  pointing at the runner, on port 4318 ([which address to use](connect-agents.md)), so the agent can read its task.
  Until then the run goes headless, and its detail says why.
- **How many agents run at once** is set in **Settings → Agent controls** for every machine, and under
  [Agents at once](#its-settings) for one of them.
- **Reviews happen there too.** The board's reviewer runs on the machine, by your review settings; the findings show
  in the task's panel as usual.
- **A custom automation's command or script** runs on the machine, in the project's folder there, as the user the runner
  runs as. The run says "on devbox".
- **Sessions and tokens** of work on the machine show on the task: a session's status, its tokens (marked "on devbox"
  in Usage) and, for agents, its transcript. Agents on your other machines can read that transcript too, to audit how
  a task went. To keep a machine's sessions to itself, switch off **Share session history** in its settings. Whoever
  owns the machine can also keep them there whatever the board says: `aboard-server share-sessions off` on the machine
  (`on` shares them again, and with no argument it says how both switches are). Nothing on the board can turn that
  one back on, and its settings then say it is off on the machine. Either switch stops its transcripts being read from
  elsewhere, Dream runs included; the board still gets each session's status, title and token counts.
- **New Claude Code, Codex or Antigravity sessions** from the hand-off menu start on the machine, in `tmux`, so they
  keep going with no terminal open; attach to them on the machine. They need `tmux` and the CLI installed there. The
  hand-off menu shows a session that can't open there greyed, with what's missing and a link to the machine's settings.
- **Archiving, deleting and moving it** to another project happen at once, as on any task.

**When the machine can't be reached**, the chip reads **devbox · offline**, the card's letter is greyed and struck
through, and the panel says since when, with **Try now**. The agent on the machine carries on meanwhile.

### When the task is finished

A task the machine holds is let go **by itself** once it is Done (its PR merged, or it was closed), Won't do or archived,
and nothing is working on it there any more: no Sail run and no busy session. There is nothing to click. If the machine
can't be reached at that moment, it happens once it can.

- **The card keeps the machine's letter**, quieter, as a note of where the task ran: **D**182 with the letter faded,
  with no pill. The panel says **Ran on devbox**.
- **The Logbook says so in one line**: "devbox handed this back: done".
- **The machine tidies up after it.** It removes the task's worktrees that have nothing to lose. A worktree with
  uncommitted changes, or with commits that aren't on GitHub, is kept, and the Logbook line names it: "Kept 1 worktree
  there with work not pushed: …". Push your work before you finish a task on a machine.
- **Reopening it** follows the usual rules: it starts where the task, or its project, is set to run.

### Pulling a task back

Click **On devbox** in the task's panel and choose **Pull back…**, then **Pull back**. The task is set to **No machine**
and stays on the board until you choose where it runs next. devbox stops its agent and pushes what it had to the task's
branch. While Sail is running something for the task on the machine, Pull back waits: the popover says so.

While devbox can't be reached the popover also offers **Take back without devbox…**, which does the same at once. Once
devbox is back, it stops its agent, pushes what was left to the branch it was on, and the task's Logbook says what it
did.

### When a machine disconnects

A machine the board hears nothing from for five minutes counts as disconnected. It may be off, asleep or only off the
network, with its agent still at work, so **the board never gives its tasks away by itself**. Each unfinished task it
holds:

- shows **devbox is disconnected** under **Needs attention**;
- has **Sail turned off**, so nothing new starts on it. Turn it on again yourself when you want it.

Then you choose. **Wait**: when devbox is back, the flag goes. **Reassign the task** to another machine. Or
[pull it back](#pulling-a-task-back).

### Reassigning a task

Click **On devbox** in the task's panel and choose **Reassign to laptop…**, then **Reassign**. It works while devbox is
connected too. The machine you pick has to be connected, with the project set up on it.

- **The task moves to laptop at once.** Laptop starts from what is pushed: from all of devbox's work if devbox answers,
  since it stops its agent and pushes first, and otherwise from what devbox had pushed.
- **When devbox comes back** it stops its agent and pushes what was left to the branch it was on, never over anything.
  The Logbook lists what it stopped and pushed, with what couldn't be pushed and where it is: files that look like
  secrets, for one, stay on devbox.
- If Sail was turned off, turn it on to have laptop start, or start a session yourself.

## A board on a machine without the app

With the desktop app on a Mac or Linux, use [its switch](install.md#keep-this-computer-connected) instead, which does this for you.

The runner's background service can also run the board itself, Cortex, with the machine's runner inside it, so that the
machine's agents have a board with no desktop app open. It is off until you switch it on there:

```sh
aboard-server service cortex on      # the board, at http://127.0.0.1:4319
aboard-server service status
```

While it is on, the runner doesn't run on its own. A part you switch off finishes its runs first (`--now` doesn't wait).
`aboard-server setup` does the same on [this computer](install.md#without-the-desktop-app). If the service was installed
by an older version, run `aboard-server service install` once more first.

## Removing a machine

Pick the machine on the Cortex page and click **Remove…**. The board tells the runner to stop connecting, takes back the tasks it
held and forgets it. The runner stays installed on the machine; to remove that too, run this there:

```sh
aboard-server service uninstall
```

## Good to know

- On macOS the runner runs while you are logged in at the Mac's desktop and stops when you log out.
- On macOS, choosing a project folder in Desktop, Documents, Downloads or another folder macOS protects makes macOS ask, on that
  Mac's screen, whether "node" may access it. Choose **Allow**, then try again. Until somebody answers, the board says the folder
  didn't open. If you chose **Don't Allow**, change it in System Settings → Privacy & Security → Files and Folders. macOS may
  ask again after the runner updates, so a folder outside those, such as `~/Projects`, is easier on a Mac without a screen.
- When a project's folder is on a network drive that stops answering, the board goes on showing the folder as it last was, and work
  in it is refused, saying the folder didn't open, until the drive answers again. Projects on other drives go on, unless two
  network drives stop answering at the same time. On macOS, one drive under `/Volumes` that doesn't answer also holds back the projects
  on the other drives there and in the folders macOS protects (such as Desktop and Documents), as the runner lets macOS ask about one
  of them at a time; those elsewhere in your home folder, such as `~/Projects`, go on.
- A board run from source (not an installed release) has no install command to show, because there is no release of
  its version to download. Install a runner of that version yourself, then run the `connect` command.

How it works underneath is in [the feature doc](../features/fleet.md).
