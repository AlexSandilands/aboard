# Your Fleet

The board can connect to other computers, such as a server or a second desktop, and run tasks on them. Together they
are your **Fleet**. On each machine in it the board keeps a small background program called the **runner**, which is
what runs a task's agents there. You manage them in
**Settings → Integrations → Fleet**.

The other machine needs Linux (x64 or arm64) or macOS (Apple silicon), with `curl` and `tar`. Nothing else has to
be installed first: the runner brings its own Node.

## Add a machine over SSH

This is the usual way. The board logs in over SSH, installs the runner, starts it as a background service and pairs
with it. Nothing is done by hand on the machine.

1. Make sure `ssh <the machine>` works from this computer **without asking for a password**, and that you have
   connected to it once before so its host key is known. The board uses your own `ssh`, with your keys, agent and
   `~/.ssh/config`.
2. Click **Add machine** and enter the SSH destination: a host, `user@host`, or a name from your `~/.ssh/config`.
3. Optionally tick **Also reach it at its Tailscale address**, give it a name and a prefix, then click
   **Install and connect**.

The install appears in the list with its steps. When it finishes, the machine takes its place.

If it fails, the row says why and what to do. The two common ones:

| It says                                         | Do this                                                              |
| ----------------------------------------------- | -------------------------------------------------------------------- |
| SSH couldn't log in without asking for a password | Set up key login (`ssh-copy-id <the machine>`), or unlock your key in the SSH agent |
| This machine has never connected to it          | Run `ssh <the machine>` once in a terminal and accept its key        |

## Add a machine with a pairing code

Use this for a machine this computer can't SSH to but can reach over [Tailscale](https://tailscale.com).

1. Click **Add machine**, choose **With a pairing code**, and copy the command it shows.
2. Run that command on the other machine. It installs the runner and prints an address and a pairing code. The
   code works once, within 10 minutes.
3. Enter the address and the code, then click **Connect**.

## A machine that connects by itself

Use this when the board can't reach the machine: the board is [in the cloud](hosting.md), or the machine is a laptop that
comes and goes. The machine opens the connection, and opens it again by itself after a restart or a lost network.

1. Click **Add machine**. On a board on your own computer, choose **The machine connects**.
2. On the machine, run the first command it shows, which installs the runner. Skip it if the runner is there already. You
   don't need the pairing code it prints.
3. On the machine, run the second command, which has your code in it:

   ```sh
   aboard-server connect https://<the board's address> K7P4-9QXM
   ```

The window then says which machine has joined. Not the one you meant? Click **Remove** there.

- The code works once, for ten minutes. **New code** gives you another, which cancels the last. Closing the window cancels
  it too.
- To type it yourself, leave the code out: the command asks for it.
- `aboard-server connect status` says how the connection is, and `aboard-server connect stop` ends it. To cut a machine off
  from the board's side, remove it from the Fleet.

**A machine that joins again**, with the runner still installed, keeps its name, its prefix and its tasks.

### When the board is on your own computer

It listens only there, so machines elsewhere can't connect until you change that. The window says so, and never changes
it for you. There are two ways:

- **Over Tailscale:** start the board with `ABOARD_BIND=private`, or `ABOARD_BOARD_BIND=private` if the
  [background service](#a-board-on-a-machine-without-the-app) runs it. Other computers can then connect as machines and do
  nothing else: the page and the API stay closed to them.
- **Over https:** put a proxy in front of the board that forwards only `/fleet/connect` and `/fleet/join`, and enter its
  address in the window.

Plain `http` is refused on an ordinary home network, since the machine's credential would travel in the open.

### A machine you wiped or reinstalled

The board sees a new machine and calls it "engine 2", beside the old "engine". To give it the old one's place, click
**Replace the old engine** in the window, or later on the machine's row. You can do so once the board has heard nothing from
the old one for five minutes.

| | |
| --- | --- |
| It gets | The name, prefix, note and settings, and the tasks |
| Tasks nobody had started | Come back to the board, set to run there, with Sail off |
| Tasks that were started | Go on there from what was last pushed, on a new branch, once their project is set up. Sail is off and each is flagged for you. Work that was never pushed is lost |
| You set up again | Each project's folder, the agents' logins and T3 Code |

Replace a machine only when its old install is gone. If it is another computer that happens to have the same name, keep
both.

## What a machine's row shows

Each machine is one line: a coloured dot, its name and prefix, how it is connected, and its version. Click it to
open it. A machine that needs something from you opens by itself.

| The row says       | What it means                                                                          |
| ------------------ | -------------------------------------------------------------------------------------- |
| Connected          | The board can talk to it. It also says which route is in use and how many runs are going |
| Can't be reached   | No route works right now. The board keeps trying, and **Try now** tries at once. The machine carries on with its tasks meanwhile. After five minutes its tasks [need you](#when-a-machine-disconnects) |
| Needs updating     | It runs a version the board can't talk to. Nothing is exchanged until it has updated   |
| Not paired         | It no longer accepts this board. Run `aboard-server pair` on it and enter the new code |

### Boards

On a server with several boards, an open machine has a table: the machine's limits first, then each board with a switch
and the limits it sets for itself. See [Several boards](boards.md#machines).

### Projects

A task runs on a machine in **that project's folder on the machine**, which you choose. The machine never clones a
project by itself. Open the machine's row: **Projects on <machine>** lists each of this board's projects that has a
git repository, with its folder there or **Not set up**. **Set up…** offers two ways:

- **Use a folder** that is already a clone of the project there. Type its path (`~/code/app` works); the machine
  checks it as you type, and suggests the clones of the same repository it finds in its home folder. It has to be
  the main checkout (not a worktree), outside the runner's own folder, with `origin` pointing at the same repository.
- **Clone into a folder** you name, new or empty, over the URL you pick. The one that pushes already work over on
  that machine is listed first. The row shows the clone's progress, and the project is set up when it finishes.

Agents work in worktrees made from that folder, and a custom automation's command or script, or a session on the
current checkout, runs in the folder itself, so it is the same project you open there in T3 Code or a terminal.
**Use another folder…** moves the project, once the machine holds none of its tasks. The same row is in Settings ›
Projects › General as **Folder on <machine>**. A project with no repository needs no folder.

Until a project is set up on a machine, its tasks can't be handed to that machine: the board says so and points you
here. If the folder is later moved or deleted, the row says **Folder missing**; set it up again.

> [!NOTE]
> **After updating from a version that cloned by itself:** the machine's earlier clones in
> `~/.aboard-runner/repos/` are not used. Pull back any tasks the machine holds, delete that `repos` folder and the
> runner's `worktrees` folder beside it on the machine, then set each project up from its row. A task the machine
> already holds keeps working in the old clone until you pull it back, and so does a scheduled automation pinned to
> the machine until its project is set up there.

### Ready for

A machine's card has a **Ready for** part: a tile for each kind of work the board starts there, ticked when it can run
and saying what's missing when it can't, then a list of just what needs you, each with the command that fixes it and a
button to copy it. **Show all checks** lists everything that was checked.

- **Headless runs** (Sail and automations) need the machine's own logins, not this one's: `claude` and `codex`,
  `gh` for pull requests, and `git push`. Once the machine has a project, `git push` is checked for each project with a
  dry run to the URL its checkout pushes to: an `https` remote needs a credential helper there (`gh auth setup-git`)
  even when an SSH key works.
- **T3 Code threads** need T3 Code running on the machine and connected to it (see below).
- **CLI sessions** need this board to log in over SSH without a password prompt, `tmux`, and each CLI you use there.
  A missing one comes with the command for that machine's system, such as `sudo pacman -S tmux`, `sudo apt install
  tmux` or `brew install tmux` (for Antigravity's `agy`, Google's own installer, `curl -fsSL
  https://antigravity.google/cli/install.sh | bash`), and `ssh-copy-id` (run on this machine) for a login that asks for a password.

Only the providers something would run there are checked: one you added but don't use there (hidden from the hand-off
menu and not used by any automation) is left out, and the card says so. When a machine is first connected, its card
opens with what it can do so far.

Where the board can help, a check has a **Fix** button, and its arrow lists every way to fix it, each saying what it
does or why it can't:

- **Fix** runs the check's own command on the machine and checks again. It is offered only for commands that need no
  password, browser or `sudo`: Homebrew installs, installing a CLI with npm or Google's installer for `agy`, and `gh auth setup-git` once `gh` is
  logged in there. If it fails, its output shows under the check.
- **Fix with agent** has Claude Code on the machine try what Fix can't, without `sudo` (installing into your home
  folder, say), with a small budget, then checks again. It is offered only where Claude Code is logged in on the
  machine and becoming root there asks for a password: where `sudo` or `doas` works without one (for any command), or
  your user is in the `docker` group, an agent could run anything as root, so the board doesn't offer it. On Linux
  it also needs `setpriv` (part of util-linux), which starts the agent so that `sudo` can't work for it at all.
- **Copy command** copies the command for you to run on the machine.

Logins that open a browser or ask for a password (`claude`, `codex login`, `gh auth login`), anything that needs
`sudo`, and `ssh-copy-id` stay yours: run them yourself, and the board checks again within a minute, or now with
**Check now**. **Stop** ends a fix that is still running.

### What each project needs there

A project can need more than the machine's own tools: a pnpm or Node version, a Rust toolchain. Each project has a
**checklist** of those, under Settings › Projects › **Checks on each machine**.

- **The first time you set a project up on a machine**, an agent reads its repository once (`package.json`, lockfiles,
  version files, CI workflows, `AGENTS.md`) and proposes checks, such as "pnpm 11: `pnpm --version` prints 11 or later".
  They show dashed, marked **Proposed**, with the exact program, what it must print and the fix. **Nothing runs until
  you accept it.** **Accept**, **Edit** or **Discard** each one, or **Add a check** of your own.
- **The board runs the accepted checks** on every machine the project is set up on, every 10 minutes, whenever you
  save, and on the machine card's **Check now**. A check only asks a tool on that machine's PATH for its version
  (`pnpm --version`, `go version`) or a package manager for one setting (`npm config get prefix`), run without a shell: it never installs
  anything (not even the pnpm a project pins) and never runs the project's code. Each check shows a badge per machine.
- **On the machine's card**, each project's row says how its checks stand ("2 of 3 checks pass"), with every check
  behind **Show checks**, and a check that fails joins **Needs you** with its fix to copy and the folder to run it in.
- **Regenerate** has the agent read the repository again. When the project's lockfiles, version files or CI workflows
  change in this machine's folder, the page says the checklist may be out of date; it never changes by itself. Regenerating keeps the checks
  you accepted and replaces only the proposals.
- The agent's run uses **Project checklists** in Settings › Agents › Models (the light tier unless you choose another)
  and its cost shows in Usage. Turn the checklist off with its switch to stop the checks and hide them from the cards.

### Routes

A route is a way to reach the machine: an SSH tunnel, or its own address (a Tailscale address or name, or an
`https` URL). A machine can have several. The board tries them in the order listed, uses the first that works,
falls to the next when one stops working, and moves back when the better one returns.

Use the arrows to reorder them, **Add route** to add an address, and the cross to remove one.

### Version and updates

The board keeps each machine on its own version. When the board is updated, it asks the machine to update too, and
the machine does so once its runs have finished. **Update now** doesn't wait, which ends the runs in flight.

- If an update fails, the machine stays on the version it had, the row says why, and **Try again** asks once more.
- A machine that is _newer_ than the board is left alone. Update the board instead.
- A runner you installed some other way than the two above can't update itself. Run the install command on it again.
- A machine that [runs tasks inside its own app](#let-this-machine-run-another-boards-tasks) updates when that app
  does. If it falls behind, the row says so: update the app on that machine.

### Name and prefix

The name is yours to change. The prefix is one to three letters or digits, suggested from the name. It numbers the
tasks made on that machine while the board can't be reached, like `#E7`, so each machine has its own, and it can't
be changed once a task carries it.

You can also give a machine a **note**, such as "strong GPU". It shows where you pick a machine, and agents can read it.
It doesn't change where anything runs.

## Choosing where a task runs

This is how it works on a board on your computer. [A board on a server](hosting.md#choosing-where-a-task-runs) differs a
little.

Once a machine is connected, a task that hasn't started can be set to run on it:

- **In the task's panel**, the chip beside its status reads **Run on this machine**. Click it and pick a machine,
  this machine, or **Project default**. Picking a machine hands the task to it there and then: the chip says **Handing
  over to devbox…**, then **On devbox**.
- **In the hand-off window** (Start in T3 Code, New Claude Code session), the same choice is the outlined first chip
  in the strip under the message box, before the folder and branch. It saves onto the task, which goes to the machine when you launch; the folder and
  branch are for that launch only.
- **For a whole project**, Settings › Projects › General › **Runs on** sets where its tasks run unless a task picks
  another machine. Changing it hands nothing over.

Who holds a task decides who can change it: until it is handed over, this board does, and an agent on the machine can
read the task but not change it. If the chip still reads **Run on devbox** (you picked it in the hand-off window, it is
the project's default, or the machine couldn't be reached), pick the machine in the panel, again if need be, to hand the task
over now. If that fails, a message says why, and the choice is kept for another try. **Pull back** is the way back
([below](#pulling-a-task-back)).

A Planned task flagged for Sail may start on the machine as soon as it is there, and the tasks it blocks that are
set to the same machine go along.

The menu sorts the machines under **Ready** (the project's folder there is shown), **Needs setting up** and **Can't
be reached**. Picking one under Needs setting up opens **Set up** for that machine first
([Projects](#projects)): once the folder is chosen, or the clone finishes, the
task (or project) is set to run there, and a task you picked it for in its panel is handed over. Cancel leaves the choice as it was. A machine on an older version, which can't
say, sits under Ready and can be picked as it is.

The choice is shown only for a project with a folder, and only while the task is in Backlog or Planned. A task set to
run on a machine shows the machine's letter in front of its number on the card, outlined: **E**182 starts on the
machine whose prefix is E.

**A Backlog task goes there with its first session.** Start a thread or a session on a Backlog task from the
hand-off window (Plan with me, say) with a machine picked, and the board hands the task to that machine first, then
starts the session there. The line under the strip says so before you send. The task then stays on that machine, in
Backlog or Planned, until you pull it back, and its Sail starts it there. The window checks first that the
machine can take it: connected, the project [set up](#projects) there, an SSH route for a terminal session, and its
T3 Code connected for a T3 Code thread. If the session still can't start once the task is there, the board takes the
task back and tells you why.

**Sail starts a Planned task there.** When Start planned tasks starts the task, it hands it to the machine first,
and the work happens there. A thread or a session from the hand-off window on a Planned task would run on this machine,
so the window won't start its work: pick **This machine** in its strip to start it here instead. Planning it from the
window (Plan with me) is fine, since that doesn't start the task, and runs on this machine. If the machine can't be
reached, or the project isn't set up there, when Sail starts the task, the run fails with the reason and nothing
starts here.

**Once a task has started it stays where it started**, until it is finished, you pull it back, or you move it for a
new session. A task that started here stays here; one that started on a machine stays there.

**Moving a started task.** To carry on with a started task on another machine, start a session that writes code on it
(Start, a new CLI session, Fix a PR) and pick the machine in the chip under the composer, **This session runs on**. The
chip then reads **Engine → Devbox**, and the line under it says the task moves there first. Before it does, the board
checks the machine with the task's code:

- Commits there that aren't pushed, or changes that aren't committed: push them first, then start again.
- An agent or a Sail run still at work on the task there: wait for it to finish, or stop it.
- The machine can't be reached: the line offers **Take back without Engine…**, which brings the task here without
  asking it. Commits it pushed are kept, and what it hasn't sent is written in the Logbook once it is back.

Sending then pulls the task back from its machine, hands it to the one you picked, and starts the session there, from
the task's branch as it is on origin. Plan with me and follow-ups don't move a task: they run where it is. A session
left on the machine the task moved from can't be opened again from the board, since the task's code is elsewhere now.

## Tasks a machine holds

A task handed to a machine is worked on there, and the board follows along. Its card's number carries the machine's
letter (**D**182), and its panel says where it is: **On devbox**.

- **What the machine does shows up on the board** as it happens. If the board was closed or the machine couldn't be
  reached, it catches up when they are connected again, in the order things happened there.
- **Screenshots an agent attaches there come to the board** a moment after the step that names them. Until one has
  arrived its pill reads "On <machine>, not here yet"; it shows by itself once it is here, and stays on the board
  after the task comes back.
- **You can still change the task on the board.** The change shows at once and is passed to the machine. While the
  machine can't be reached the panel counts what is waiting, **On devbox · 2 waiting**, marks the step you changed
  with a clock and the Logbook line with "waiting for devbox", and the card's letter gets an amber dot. Those changes
  are applied when it is back, after whatever happened there meanwhile. A change the machine can't apply any more (you
  checked off a step the agent had deleted) is taken back, and the task's Logbook says so.
- **Sail runs on the machine, by itself.** The machine runs your Sail automations for the tasks it holds,
  with the switches you set on the board, even while this computer is off: it starts a flagged task once its
  blockers are done, then reviews, fixes and merges its PR. Its runs show here with **on devbox** once the board hears
  from it, and so do its notifications. The agent works in a worktree there, from what is on GitHub, with the
  machine's own logins. Push the task's branch before you hand it over; the board tells you when a branch of the task
  has commits that aren't pushed, since the machine can't see them. An automation set to T3 Code (or Auto) starts a
  thread in the machine's own T3 Code, which shows in your T3 app like any other, once T3 Code there is connected and
  has the project (its Projects list says, and adds it), and a CLI there has an MCP server pointing at the runner,
  on port 4318 where the machine has only the runner
  ([which address to use](connect-agents.md#on-a-machine-that-runs-tasks-for-your-board)), so the agent can read its
  task. Until then the run goes headless, and its detail says why.
- **To keep a chain going while this computer is off**, hand over the tasks of the chain that should run there. A
  task the board keeps waits for the board.
- **Each machine has its own limits.** In **Settings → Sail → Limits & safety**, pick the machine under
  **Limits for** to set how many runs it may have at once, its daily caps and its quiet hours. Until you do, it goes
  by this board's. **Pause Sail** reaches every machine; while one can't be reached, the Sail page and the
  header say it hasn't got it yet.
- **A scheduled automation can run on a machine** too: open it in Settings → Sail and pick the machine under
  **Runs on**. It then runs there whether or not this computer is on.
- **Reviews happen there too.** Review rounds open and the board's reviewer runs on the machine, by your review
  settings; the findings show in the task's panel as usual, and Run review or resolving a finding on the board
  reaches the machine.
- **A custom automation's command or script** for the task runs on the machine, in the project's folder there, as the
  user the runner runs as. The run says "on devbox".
- **Sessions and tokens** of work on the machine show on the task: a session's status, its tokens (marked "on
  devbox" in Usage) and, for agents, its transcript.
- **New Claude Code, Codex or Antigravity sessions** from the hand-off menu run on the machine, and so does **Open in
  terminal** for a session there, Sail's included. Your terminal connects with `ssh` and the session runs in
  `tmux` on the machine, so it keeps going when you close the terminal; opening it again picks it up where it is. This
  needs an SSH route to the machine (or Tailscale, where `ssh <its tailnet name>` works for you), key login without
  a password prompt, and `tmux` and the CLI installed there. The hand-off menu shows a session that can't open there
  greyed, with what's missing and a link to the machine's card; if something is found missing only on launch, the
  board says which one, and offers a T3 Code thread on the machine instead (or, when its T3 Code isn't connected yet,
  takes you to connect it). Pasted images can't go with such a session yet.
- **T3 Code threads** for the task start in the machine's own T3 Code, and open in your T3 Code app when that
  machine is connected to it. Run T3 Code on the machine (the desktop app's SSH environment for it counts), then
  connect it from **Settings → Integrations → Fleet**: open the machine, and under **T3 Code on the machine** paste
  a pairing link. The info icon there has the steps: in the T3 Code desktop app, switch to the machine's
  environment, open Settings → Connections there and create a link that allows "Operate tasks" (or threads can't be
  started), then paste it and press **Connect**. On the machine itself, `t3 auth pairing create --ttl 10m` prints a
  token that works too. A T3 server the desktop app started over SSH stops when the app disconnects, and the badge
  then reads **Not running**; `t3 service install` (or `t3 up`) on the machine keeps one running. A machine that runs
  the board app itself uses that app's T3 Code connection: connect it there. Threads go in the project T3 Code there has for the
  project's folder, so they sit with the threads you start yourself. Under each set-up folder in **Projects on
  <machine>**, a line says whether T3 Code there has it: **In T3 Code on <machine>** (it finds the folder itself, or
  another clone of the same repository you already opened there), or **Not in T3 Code** with **Add**, which makes
  the project in T3 Code for you. Nothing is added without you. Until it is, the hand-off menu's **New T3 Code thread
  on <machine>** is off and says why.
- **Archiving, deleting and moving it to another project wait for the machine.** Do them as on any task: the card
  stays where it is with an **Archiving**, **Deleting** or **Moving** badge, and the board takes the task back once
  nothing works on it there, then does it. While the machine is offline they wait until it is back; a delete can
  also take the task back without it, losing what its agent did since it was last reached. Cancel one from the
  task's machine chip. **Moving it to another board** is the one thing to do by hand: take it back first, then move
  it from the other board.
- **Archiving or deleting its project waits the same way**, for every task of it a machine holds. The lane stays on
  the board until the last of them is back; the project's settings say which ones it waits for, with **Cancel**, and
  no more of its tasks can be handed to a machine meanwhile.
- **A task made on the machine while the board can't be reached** gets the machine's prefix in its number, like
  `#E7`, and keeps it. Use it like any other number: `#E7` finds the task in search, and is a link in notes.
- **With Cortex, an agent on the machine uses the board itself.** It can read and change any task, plan an epic or
  file new tasks, which get Cortex's numbers, and the Logbook says which machine it was on ("claude-code on devbox").
  The machine keeps no copy of the task: Cortex has it, and sends the work with it. While Cortex can't be reached, the
  agent is told so and keeps working on the code, and the board's tasks can't be changed from the machine meanwhile.

**When the machine can't be reached**, the chip reads **devbox · offline**, the card's letter is greyed and struck
through, and the panel says since when, with **Try now**. The agent on the machine carries on meanwhile.

### When the task is finished

A task the machine holds comes back to the board **by itself** once it is Done (its PR merged, or it was closed) or
Won't do, and nothing is working on it there any more: no Sail run, no job and no busy session. There is
nothing to click. If the machine can't be reached at that moment, the task comes back once it can.

- **The card keeps the machine's letter**, quieter, as a note of where the task ran: **D**182 in a softer colour,
  with no pill. The panel says **Ran on devbox**.
- **The Logbook says so in one line**: "devbox handed this back: done".
- **The machine tidies up after it.** It removes the task's worktrees and branches that have nothing to lose (a
  session still open there keeps its folder). A
  worktree with uncommitted changes, or with commits that aren't on GitHub, is kept, and the Logbook line names it:
  "Kept 1 worktree there with work not pushed: …". Push your work before you finish a task on a machine.
- **Reopening it** follows the usual rules: it starts where the task, or its project, is set to run.

### Pulling a task back

Click **On devbox** in the task's panel and choose **Pull back to this machine…**, then **Pull back**. The machine gives
the task back with everything it did, this machine fetches the task's branch, and its runs, reviews and sessions
happen here from then on. While Sail is running something for the task on the machine, Pull back waits: the
popover says so.

Pulling back needs the machine, so its last changes come with the task. While it can't be reached the popover also
offers **Take back without devbox…**, which brings the task back at once. Commits devbox pushed are kept. What it did
since the board last heard from it isn't applied; once devbox is back, it stops its agent, pushes what was left to the branch
it was on, and the task's Logbook says what it did meanwhile.

### When a machine disconnects

A machine the board hears nothing from for five minutes counts as disconnected. It may be off, asleep or only off the
network, with its agent still at work, so **the board never gives its tasks away by itself**. Each unfinished task it
holds:

- shows **devbox is disconnected** under **Needs attention**;
- has **Sail turned off**, so nothing new starts on it. Turn it on again yourself when you want it.

Then you choose. **Wait**: when devbox is back, the flag goes and everything it did arrives. **Reassign the task** to
another machine. Or **take it back** to this one.

A task you take back while devbox is away says **Waiting for devbox to let go** until devbox is back and has stopped work on
it, or you remove devbox. Sail leaves it alone until then, however long that takes, since devbox's agent may still be at
work. You can still merge its pull request yourself: **Merge now**.

### Reassigning a task

Click **On devbox** in the task's panel and choose **Reassign to laptop…**, then **Reassign**. It works while devbox is
connected too. The machine you pick has to be connected, with the project set up on it.

- **If devbox answers**, it stops its agent and pushes its work first, so laptop starts from all of it. **If it
  doesn't**, laptop starts from what devbox had pushed.
- **Laptop works on a new branch**, named after the old one (`fix-login-laptop`). An open pull request gets a new one from that
  branch, linked to the task in the old one's place. The old branch and its pull request stay as they are on GitHub; close
  that pull request when you no longer need it.
- **When devbox comes back** it stops its agent and pushes what was left to the old branch, never over anything. The
  Logbook lists what it stopped and pushed, with what couldn't be pushed and where it is: files that
  look like secrets, for one, stay on devbox.
- **What devbox changed on the task meanwhile isn't applied**, so it can't undo laptop's work. It is in the
  Logbook in full: the steps it marked, its notes and its handover. With Cortex there is nothing to hold back: the task
  moves to laptop at once, and what an agent on devbox does to it goes to the board like any change.
- If Sail was turned off, turn it on to have laptop start, or start a session yourself.

## Let this machine run another board's tasks

A computer with its own board, a laptop say, can also be a machine another board runs tasks on, without installing
anything else. Its own board and the other board's tasks stay apart: they never appear on its board.

1. On this computer, open **Settings → Integrations → Fleet** and switch on **Let other machines run tasks here**
   under **This machine**. In the desktop app, the tray's **Run tasks for another board…** opens it.
2. If the other board reaches this computer over Tailscale, also switch on **Reachable over Tailscale**. Over SSH,
   leave it off.
3. Click **Make pairing code**. On the other board, choose **Add machine → By pairing code** and enter the address
   and the code shown here.

For a board in the cloud ([Cortex](hosting.md)), the desktop app does all of this in one click: show that board in the
app and click **Use this computer** in its **Settings → Integrations → Fleet**
([In the desktop app](hosting.md#in-the-desktop-app)).

Once paired, the row says which board it works for and how many of its tasks it holds. **Unpair** ends it; the
tasks it holds stay on this computer until that board takes them back. It works for one board at a time, and can't
pair with its own.

Agents on this computer use the same board address for both boards' tasks. The board passes on a call about the
other board's task by itself. If both boards have a task with the same number, the call is refused and both tasks'
ids are listed: the agent calls again with the one it means.

## A board on a machine without the app

The runner's background service can also run a board for that machine's own agents, so that they have one with no desktop
app open. It is off until you switch it on there:

```sh
aboard-server service server on      # the board, at http://127.0.0.1:4317
aboard-server service runner off     # stop running tasks for another board
aboard-server service status
```

Both parts switch by themselves, and one that is switched off finishes its runs first (`--now` doesn't wait). The board
keeps its data in `~/.aboard`, the same place as the desktop app. On Linux the app uses the service's board when it is
on; the two never run side by side.

Or run Cortex there, the server the first run starts on [this computer](install.md#without-the-desktop-app), with the
machine's runner inside it: `aboard-server service cortex on`, at `http://127.0.0.1:4319`. While it is on, the runner
doesn't run on its own.

If the service was installed by an older version, run `aboard-server service install` once more first.

## Removing a machine

Open the machine and click **Remove machine…**. The board unpairs from it and forgets it. Tasks it held come back
to the board as the board last saw them. The runner stays
installed on the machine; to remove that too, run this there:

```sh
aboard-server service uninstall
```

## Good to know

- The list of machines and their routes belongs to this computer. It isn't part of a backup.
- The runner a board lets other machines use is part of that app: it stops when the app quits, and updates with it.
- On macOS the runner runs while you are logged in at the Mac's desktop and stops when you log out.
- A board run from source (not an installed release) can't install over SSH, because there is no release of its
  version to download. Pair with a runner you started yourself instead.

How it works underneath is in [the feature doc](../features/fleet.md).
