# Several boards

One board holds all your projects, and for most people that is enough. Make another to keep things apart, such as a board
for personal projects beside the one for work. This works with Cortex on your computer and on
[a server you host](hosting.md).

Each board has its own projects, tasks and task numbers, saved views and notifications. No task on one shows on
another.

## What boards share

Your boards have one set of settings: change one in Settings on any board and it changes on all of them, straight away.
That goes for providers, models, skills, keybindings, notification switches, machines and [Sail](sail.md) too:

- An automation that is on for every project runs on the projects of every board, a new board's included. To have it on
  one board only, switch it on for that board's projects instead.
- **Pause Sail** pauses every board.

## Make a board

1. Open **Settings → Boards** and click **New board…**.
2. Give it a name and a colour, and click **Make and open**.

It uses the settings your boards share, so automations that are on for every project run there too. It is
[backed up](#backups) with the others.

## Switch between boards

Once there are two, the open board's name is in the top bar, where it said **Board** before. Click it and pick another.
Each board has its own address with its name in it, such as `/b/personal/`, so you can bookmark one or keep two open in two
tabs. Your first board is at the server's own address. The tab says which board it is.

Renaming a board changes its address, and a bookmark of the old one then shows your other boards instead. For a link that
goes on working, use **Copy link** in the board's **⋯** menu in **Settings → Boards**, or in a task's menu.

Pop-ups and badges come from the boards you have open. A board you haven't open keeps its notifications in its inbox.

## Agents

Your agents stay connected as they are, with one connection for all your boards. The board is found from the task, folder
or repository an agent names, and its replies say which board they are about.

- A folder no board knows yet becomes a project on your first board. For a project that belongs on another, say so once:
  "add this to my Personal board".
- Two boards can both have a task #12. Copy the prompt from the task's own board, which names it, or tell the agent the
  board's name. When it isn't clear which board is meant, the agent is asked instead of changing the wrong one.
- Two boards can have a project for the same folder or repository. Tell the agent which board a new task belongs on.
- An agent can list your boards, but can't make, archive or delete one.

Limits on how many agents run at once count every board a machine works for, since they share it.

## Machines

A machine in your [Fleet](fleet.md) works for every board, a new one too, and runs their tasks at the same time. You add
it once, on any board. To choose which machine a project's tasks run on, set the project's
[Runs on](fleet.md#choosing-where-a-task-runs).

A machine's limit, how many agents run at once, is for all its boards together. When it is full, the boards take turns.

## The Boards page

**Settings → Boards** lists every board with how many tasks it has and when it was last used. **Open** goes to a board.
The rest is in its **⋯** menu: **Name and colour…**, **Download as a file**, **Copy link**, **Copy folder path** (where the server keeps
it), **Archive…** and **Delete…**.

**Archive…** puts away a board you are done with. It goes under **Archived** at the end of the list, and its menu can still open it to read,
but nothing runs on it and nothing can be changed. Its machines disconnect. **Restore** brings it back as it was. You
can't archive your last board, or one that agents are at work for.

**Delete…** is for an archived board, or one that can't be opened. It removes the tasks, history, images and the
worktrees in the board's folder for good, so it asks you to type the board's name. While a worktree has changes that
aren't committed, here or on a machine, it says which and deletes nothing. A backup on GitHub stays where it is, and the bucket of a server you host
keeps its copy for seven more days.

### A board that can't be opened

If a board's file is missing or damaged, the page says what is wrong and your other boards go on working. Put the file
back, such as from a backup, and click **Try again**.

## Move a project to another board

To split a board, say into a personal board and a work board, move a project with all of its tasks to another board of
the same server:

1. Open the project's settings (right-click it in the sidebar) and find **Archive or delete → Move to another board…**. Only the
   owner sees it, and General can't move, but [its tasks can](#move-tasks-to-another-board).
2. Pick a board, or **New board…** with a name and a colour.
3. Check what it says will happen:
   - Tasks whose number is taken there get a new one, and show **was #12 on Main** when you open them.
   - Links to tasks of other projects (blocks, blocked by, closed by) are dropped. A task that loses a blocker that
     isn't done has its Sail flag turned off.
   - Its recurring tasks and the project's own Sail switches are turned off there, and its own switches for custom
     automations go to Preview. An automation that is on for every project goes on with it.
4. If something is in the way, it says what: a task that is running, a machine that holds one of its tasks and can't be
   reached, or tasks that are on that board already.
5. If the other board has a project with the same folder or repository, it asks whether to put the tasks into it.
6. Click **Move project**, then **Open** the board.

The old board keeps a note of each task, so an old link, number or search leads to the task where it is now, and agents
that use an old number are told where it went. Tasks keep their ids. To undo a move, move the project back; tasks get their
old numbers again.

A project moves only between boards of the same server. To copy a board to another server, see below.

## Move tasks to another board

To move one task, or a few, and leave their project where it is:

1. Right-click the task and choose **Move to board…**. For several, [select](using-the-board.md#selecting-several-tasks) their cards first, then
   right-click one of them. It is in the open task's menu and the command palette too. You see it when you have
   another board, and only as the owner.
2. Pick the board. The project there with the same repository is chosen for you, and General's tasks go to General. If there
   is none, or you want another, choose the project.
3. Check what it says will happen:
   - A task whose number is taken there gets a new one, and shows **was #12 on Main** when you open it.
   - A task leaves its epic, and links (blocks, blocked by, closed by) with tasks that stay are dropped. Links between tasks you
     move together are kept.
   - Its Sail flag is turned off, and no agent starts on it there until you approve it again.
   - A task set to run on a machine that may not run the other project follows that project's choice instead.
   - A task with a target branch of its own loses it when the other project is of another repository.
4. If something is in the way, it names the tasks, such as one an agent is working on. Nothing moves until all of them can.
5. Click **Move**, then **Open** the board, or stay where you are.

Their plan, notes, images, links and history go with them, and old numbers and links lead to where they are now. Epics move
only with their whole project. If you move a task back, it gets its old number again, but not its epic or links.

## Copy a board to another server

A single board doesn't move between servers. Instead:

- To bring in the boards your computer had before Cortex, see
  [Bringing your old boards into Cortex](install.md#bringing-your-old-boards-into-cortex).
- To copy a board to another Cortex, open its **⋯** menu in **Settings → Boards** and choose **Download as a file**. On
  the other server, click **Add from a file…** in **Settings → Boards** and choose the file: it shows the boards in it
  before anything is uploaded. If Sail is on, on either side, it pauses there on every board until you resume it. The board
  here keeps running: archive or delete it once you use the copy. Each project's folder is chosen again there. Anyone with
  the file can read the board's tasks.
- In a terminal, `aboard boards export` and `aboard boards import` do the same ([the command line](command-line.md#save-a-board-to-a-file)).
- To copy every board in one file, use **Download everything** in **Settings → Backups**.
- To move everything, every board with your devices and machines, [move the server](hosting.md#moving-your-server).

## Backups

[One backup](configuration.md#backup-and-restore) has every board, new and archived ones included, each in a folder of its
own. You can restore one board, or a few of its tasks, without changing the others. A board you delete stays in the
repository, and **Restore…** in **Settings → Backups** can bring it back. The [bucket](hosting.md#the-bucket) has every board
too.

The `pnpm backup` commands are about your first board unless you add `--board Personal`.
