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

A project moves only between boards of the same server. To copy a board to another server, see below.

## Copy a board to another server

A single board doesn't move between servers. Instead:

- To bring in the boards your computer had before Cortex, see
  [Bringing your old boards into Cortex](install.md#bringing-your-old-boards-into-cortex).
- To copy a board to another Cortex, open **Settings → Integrations → Boards → Board files**, pick the board under
  **Export** and click **Download**. On the other server, click **Import…** under **Import a board file** and choose the
  file. The board here keeps running: archive or delete it once you use the copy. Each project's folder is chosen again
  there.
- To move everything, every board with your devices and machines, [move the server](hosting.md#moving-your-server).

## Backups

Each board is [backed up to GitHub](configuration.md#backup-and-restore) by itself, so set it up on each one. They can
share a repository: a new board offers the one you use already, and gets its own folder in it. The
[bucket](hosting.md#the-bucket) of a server you host has every board. The `pnpm backup` commands are about your first board
unless you add `--board Personal`.

With a shared repository you can also move tasks from one board to another: on the board they should go to, open
**Settings → Board → Data → [Move tasks…](configuration.md#working-across-machines)** and pick the other board's folder.
