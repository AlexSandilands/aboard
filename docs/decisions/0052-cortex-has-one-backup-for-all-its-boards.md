# 0052 Cortex has one backup for all its boards

Status: Accepted. Decided with the owner on 2026-12-24 (Alex), and what happens to a public repository at the update on 2026-12-25.

Changes [0033](0033-a-server-holds-several-boards.md) and [0050](0050-the-boards-of-a-server-share-one-set-of-settings.md),
which left each board a backup of its own.

## Context

The backup to GitHub was made for a computer with one board: a repository, a folder named after the machine, an interval.
When a server came to hold several boards (0033), each got all of that again. A new board had no backup until somebody
thought of it, and nothing said so. Two boards could share a repository only by taking turns in it. The settings asked for
a machine's name when what was backed up was a board, and restoring asked whether to take over a machine's folder.

Meanwhile the machine had stopped being a place where boards are (0041, 0042), so moving tasks from one machine's backup to
another's had nobody left to use it.

## Decision

- **One backup, the server's.** One GitHub repository, one key, one clone and one schedule, every hour. It holds every board,
  archived ones and new ones included. There is nothing to set but the repository.
- **The repository's layout stays**: a folder per board, with the same files, owned by the board whose `instanceId` is in its
  manifest. So everything already backed up stays readable, with its history, and a released version's repository can be
  connected as it is.
- **Folders name themselves** after the board, or the next free name. A board keeps its folder for good.
- **One board that can't be read never stops the others**, and the status names it.
- **A failure is told once, after a day**, to every board's inbox, and takes itself back.
- **Bringing boards back makes new boards.** Connecting a repository offers those in it that aren't here, and so does Restore.
  They come through the way boards from before Cortex do (0045), all or nothing. Taking over another machine's folder goes.
- **Moving tasks between machines through the backup goes.** A project moves between boards whole (0040).
- **At the update the first board's connection becomes the server's**, or the first one found. Others stop, and their
  repositories stay as they are.
- **When that repository is public, the update stops and asks.** It was chosen for one board, and the others would become public
  with it, for good. The connection stays, but nothing is sent, by the hour or by hand, until the owner connects a private
  repository or clicks **Back up anyway**. The server holds to that by the rule connecting has, so it also waits while GitHub
  doesn't say whether the repository is private; that case follows from the rule and wasn't decided by itself. A private one
  goes on without a question.
- **The bucket stays apart.** It is set where Cortex is hosted, copies the databases as they change, and starts a lost server
  again by itself. The page shows how it is doing.
- **Only the owner reaches any of it**, at a device that can manage Cortex (0051), reading included, as it holds every task of
  every board, deleted ones too.

## Consequences

- A board can't be left out of the backup, or go to a repository of its own. Boards that must not share one need two servers.
- Whoever can read the repository can read every board.
- Code that adds something to the server that must survive losing it has two places to think of: a board's dump, and the
  bucket. The git backup has nothing of `server.sqlite` but the shared settings each board's dump carries.
- `/api/backup/*` is the server's, answered at every board's address. A board has no backup settings.
- Two servers may share a repository, so nothing may write outside its own boards' folders but `backup.json`, whose bytes are
  the same for all.
- After the update the boards may have no new backup until the owner looks. A day of that is told like any failure.
- Going back to an older version leaves its boards without a backup until each is connected again.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Turn the backup on by itself for each new board, in the first one's repository | The same work many times over, with as many states to show and keys to keep |
| One folder for the whole server, `server.sqlite` included | Existing backups would need another reader, and a board couldn't be restored by itself |
| Go on in the folder a board was brought back from | Two computers would write to one folder whenever the first isn't gone after all |
| Ask at the update which repository to keep | A question for the few with two, whose answer Connect gives them any time |
| Go on with a public repository at the update, and warn afterwards | What was pushed is public by then, and stays in the history |
| Tell of every failed run | A laptop is offline every evening |
