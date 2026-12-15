# Several boards

One board holds all your projects, and for most people that is enough. Make another to keep things apart, such as a board
for personal projects beside the one for work. This works on your computer and on
[a server you host](hosting.md).

Each board has its own projects, tasks and task numbers, settings, [Sail](sail.md), notifications, machines and backup.
Nothing on one shows on another.

## Make a board

1. Open **Settings → Integrations → Boards** and click **New board…**.
2. Give it a name and a colour, and click **Make and open**.

It starts with the settings of the board you are on. Sail is off and it has no backup to GitHub until you set those up
there.

## Switch between boards

Once there are two, the board's name is at the top of the sidebar. Click it and pick another. Each board has its own
address, so you can bookmark one or keep two open in two tabs. The tab says which board it is.

Pop-ups and badges come from the boards you have open. A board you haven't open keeps its notifications in its inbox.

## Agents

Your agents stay connected as they are, with one connection for all your boards. The board is found from the task, folder
or repository an agent names, and its replies say which board they are about.

- A folder no board knows yet becomes a project on your first board. For a project that belongs on another, say so once:
  "add this to my Personal board".
- Two boards can both have a task #12. Copy the prompt from the task's own board, which names it, or tell the agent the
  board's name. When it isn't clear which board is meant, the agent is asked instead of changing the wrong one.
- An agent can list your boards, but can't make, archive or delete one.

Limits on how many agents run at once count every board on the same computer, since they share it.

## Machines

A machine in your [Fleet](fleet.md) works for every board, a new one too, and runs their tasks at the same time. You add
it once, on any board. To keep a board's tasks off it, open the machine on the Fleet page and switch that board off in
its table: it takes nothing new from that board and finishes what it already has.

The machine's limits (tasks at once, runs and spend a day, quiet hours) are for all its boards together. In the same
table a board can have lower numbers of its own, or quiet hours of its own instead of the machine's; an empty cell
follows the machine. When the machine is full, the boards take turns.

## The Boards page

**Settings → Integrations → Boards** lists every board with its tasks, when it was made and last used, and the folder it
is stored in. Click a board's dot to change its colour, or the pencil to rename it.

**Archive…** puts away a board you are done with. It stays in the list, grayed out, and you can still open and read it,
but nothing runs on it and nothing can be changed. Its machines disconnect. **Restore** brings it back as it was. You
can't archive your last board, or one that agents are at work for.

**Delete…** is for an archived board, or one that can't be opened. It removes the tasks, history, images, settings and the
worktrees in the board's folder for good, so it asks you to type the board's name. While a worktree has changes that
aren't committed, it says which and deletes nothing. A backup on GitHub stays where it is, and the bucket of a server you host
keeps its copy for seven more days.

### Boards on your other machines

Below this server's boards, the page lists the boards stored on each connected machine's own computer: in the desktop
app there, or the board its service runs. While the machine is online you can make a board there, rename it, change its
colour, archive, restore or delete it; every question names the machine, and the machine checks its own rules, so it
refuses to archive a board its agents are working for. A machine that is offline is grayed out with when it was last
seen, and nothing in it can be changed until it is back. You can't open those boards from here: open them on that
computer.

Only you can do this, from the page: an agent's or a machine's credential can't.

### A board that can't be opened

If a board's file is missing or damaged, the page says what is wrong and your other boards go on working. Put the file
back, such as from a backup, and click **Try again**.

## Move a project to another board

To split a board, say into a personal board and a work board, move a project with all of its tasks to another board of
the same server:

1. Open the project's settings (right-click it in the sidebar) and find **Danger zone → Move to another board**. Only the
   owner sees it, and General can't move.
2. Pick a board, or **New board…** with a name and a colour.
3. Check what it says will happen:
   - Tasks whose number is taken there get a new one, and show **was #12 on Main**.
   - Links to tasks of other projects (blocks, blocked by, closed by) are dropped. A task that loses a blocker that
     isn't done has its Sail flag turned off.
   - Its recurring tasks and the project's own Sail switches are turned off there, and custom automations it uses arrive
     in Preview.
4. If something is in the way, it says what: a task that is running, a machine that holds one of its tasks and can't be
   reached, or tasks that are on that board already.
5. If the other board has a project with the same folder or repository, it asks whether to put the tasks into it.
6. Click **Move project**, then **Open** the board.

The old board keeps a note of each task, so an old link, number or search leads to the task where it is now, and agents
that use an old number are told where it went. Tasks keep their ids. To undo a move, move the project back; tasks get their
old numbers again.

A project can't move to a server you host this way. Move it to a new board, then move that board (below).

## Move a board to a server you host, or back

A board can move between your computer and [a server you host](hosting.md) (Cortex), whichever way. The whole board is
copied, with its tasks, plans, notes, reviews, labels, templates, automations, trash and images, to a new board there,
and the copy it leaves is turned off, so you never work on two copies by mistake. You always start it on your computer,
as the server can't reach a computer at home.

1. On your computer, open **Settings → Integrations → Boards → Move board** and click **Move…**.
2. Pick **This board to Cortex** or **A board from Cortex**, and type the server's address.
3. Check what it says will move. If something is in the way, it says what and how to fix it:
   - **A task is running**: a Sail run, an agent session or a T3 Code thread at work. Stop it, or wait for it.
   - **A task is held by a machine**: take it back from the machine first.
   - **Two projects share a repository**: the server keeps one project per repository. Move the tasks of one to the
     other, then delete the empty one.
   - **The server is too old**, or this app is: update the one it names.
4. Leave **Delete the old board** off unless you are sure. Click **Continue on Cortex**.
5. Your browser opens the server. Sign in if it asks, check what it says, and click to allow the move. Moving from the
   server, pick the board there. The browser comes back to your computer.
6. The move screen shows each step. When it is done, click the link to open the new board.

Then:

- Sail starts paused on the new board. Turn it on when you are ready.
- Your [machines](fleet.md) aren't moved: add them to the new board again. Connect your agents to the new board's address.
- Moving to the server, each project keeps its repository. Moving to your computer, a project gets its folder from
  another board here with the same repository, or you choose one in its settings.
- Sail's run history, the inbox and settings that belong to the computer, such as the backup setup, stay behind.
- On the server, the moved tasks count as approved by you, apart from any that came from an email.

The old board stays in the list, archived and read-only, and says where it went. Agents that still use it are told the
new address. **Turn back on…** makes it a working board again, separate from the new one: changes on one don't reach the
other. With **Delete the old board** on, it is deleted instead, once the new board has been checked; a board backed up to
GitHub gets one last backup first.

If the connection drops, the move waits and tries again by itself; **Try again now** doesn't wait. **Cancel move** stops it
and turns the old board back on. If it fails, nothing is moved: the board is where it was, and the screen says why. In the
rare case the computer can't tell the server that the move stopped, the board here stays archived; look on the server,
and if the board isn't there, turn this one back on.

## Backups

Each board is [backed up to GitHub](configuration.md#backup-and-restore) by itself, so set it up on each one. They can
share a repository: a new board offers the one you use already, and gets its own folder in it. The
[bucket](hosting.md#the-bucket) of a server you host has every board. The `pnpm backup` commands are about your first board
unless you add `--board Personal`.

With a shared repository you can also move tasks from one board to another: on the board they should go to, open
**Settings → Board → Data → [Move tasks…](configuration.md#working-across-machines)** and pick the other board's folder.
