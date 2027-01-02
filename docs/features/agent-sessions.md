# Agent sessions

Board tasks: #69, #115 (starting sessions), #96 (Codex sessions and models), #185 (sessions on a machine), #251
(Antigravity sessions), #259, #609 and #626 (Codex's live status), #276 (both on macOS). Verified against Claude Code 2.1.301 and Copilot CLI 1.0.85 on
Windows (October 2026), codex-cli 0.166.0, 0.172.0 (November 2026) and 0.180.0 (December 2026) on Linux and agy 1.5.19 and 1.5.20 on Linux
(November and December 2026; #272 for agy's working, idle and waiting states; #327 for a Sail edit run over
`agy acp` 1.5.24), and on macOS 27.3 agy 1.6.7 and codex-cli 0.180.0 (January 2027).

An agent in Claude Code, Codex, Copilot CLI or Antigravity links its own session to the task it works on, or the board
starts a session itself from the hand-off menu: it links a Claude Code or Copilot CLI session, and a Codex or
Antigravity session links itself ([Starting a session](#starting-a-session)).
The board then shows whether that session is still running (Codex and Antigravity on Linux and macOS only: see
[Live status](#live-status)) and, for a session on a connected machine, offers **Open on <machine>**, which resumes it
in tmux there, with **Copy resume command** (**Copy attach command** for one in tmux) as a fallback. T3 Code threads
already link back to their conversation ([agent hand-off](agent-handoff.md)); this does the same for sessions run in
a terminal, and gives a session inside T3 Code a way out to one.

Cortex, the only server, has no terminal and runs no CLI itself, so every session the board starts or opens runs on a
connected machine ([On a machine](#on-a-machine)). What this page says of a terminal on "this machine" is code the
server still has, which Cortex refuses with `NEEDS_RUNNER` (`CLOUD_STANDS` in `integrations/cortex.ts`). The providers'
detection and the model scans run on each machine, and Cortex keeps what each last reported
([Plan limits](plan-limits.md#each-machines-report)).

## How it works

### Linking a session

The agent calls `link(task, agentSession: {harness, sessionId, cwd}, label)`. Each harness puts the id in an env
var the agent reads with its shell:

| Harness     | `harness`     | Id from                                                                                                           | Resume                    | Fork                                  |
| ----------- | ------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------- |
| Claude Code | `claude-code` | `$CLAUDE_CODE_SESSION_ID`                                                                                         | `claude --resume <id>`    | `claude --resume <id> --fork-session` |
| Codex       | `codex`       | `$CODEX_THREAD_ID` (checked on codex-cli 0.166.0: the same id as `thread.started`)                                | `codex resume <id>`       | none                                  |
| Copilot CLI | `copilot-cli` | `$COPILOT_AGENT_SESSION_ID`                                                                                       | `copilot --resume=<id>`   | none                                  |
| Antigravity | `antigravity` | `$ANTIGRAVITY_CONVERSATION_ID` (checked on agy 1.5.19: the conversation's id, as stream-json's `conversation_id`) | `agy --conversation <id>` | none                                  |

Antigravity's CLI is `agy`, never `antigravity` (the Antigravity app). Like Codex it picks its own id
(`presetSessionId` false), so a session the board starts links itself. Sail's headless edit runs use it too
([sail](sail.md#headless-drivers)). Its other headless runs (read-only and no-tools, over ACP) link no
session: their conversation lives in a temporary folder removed when the run ends, so there is nothing to reopen, and
the run's detail says so ([The ACP driver](sail.md#the-acp-driver)). Every per-harness branch is an exhaustive `switch` or `Record` (`assertNever` in
`packages/contracts/src/exhaustive.ts`), so no harness falls back to another's behaviour.

**Antigravity inside T3 Code** links only its T3 thread, never an `agentSession`: every self-link text says so
(`SELF_LINK_ANTIGRAVITY_IN_T3` in `selfLink.ts`), and the agent tells by `$T3CODE_THREAD_ID`, which T3 Code sets in the
CLIs it runs. T3 Code can run agy with a folder of its own, where the user's agy doesn't look, so `agy --conversation`
couldn't reopen it. The board can't tell such a link from a native one (agy says `antigravity-client` in T3 Code too),
so a resume in a terminal (`resume` in `agentSessions.ts`) checks first that agy keeps the conversation here (`~/.gemini/antigravity-cli/conversations/<id>.db`)
and otherwise refuses with a message to open it in the app it ran in. Claude Code and Codex inside T3 Code share their
CLI's folder, so they link both.

**Conversations in the Antigravity app.** The desktop app (checked on 2.36.0) reads agy's `~/.gemini/config`, MCP servers
and skills included, so registering the board for agy gives the app's agents its tools too. The app sets
`$ANTIGRAVITY_CONVERSATION_ID` for its commands, so its agents link `antigravity` sessions like agy's. The app keeps
them in `~/.gemini/antigravity/conversations/<id>.db`, where agy doesn't look. `antigravityConversationOwner` in
`agentSessions.ts` says whose a conversation is: agy's when it has `conversations/<id>.db` (agy's wins if both do), else
the app's, else neither. Status reads `unknown` for the app's: it holds no lock on an open, idle conversation, so its
`presence` files say nothing. That resume refuses it with a message to open it in the Antigravity app. Reading its
real status, and opening it in the app, are left to #141.

Codex sessions are linked by agents running in Codex, like the other two, and by Sail's headless runs
([sail](sail.md#headless-drivers)), which read the id from `codex exec`'s first event. Codex picks its own
session id (`AGENT_HARNESSES.codex.presetSessionId` is false), so a Codex session the board starts from the hand-off
menu can't be linked before it runs: its prompt tells it to link itself ([Starting a session](#starting-a-session)).
The board resumes one with `codex resume <id>` and never forks it. On Linux and macOS it reads whether a Codex session is open
from the thread's writer lock ([Live status](#live-status)).

The link is an `agent_session` link stored under `agent-session://<harness>/<id>`, so linking the same
session twice returns the first link; a different folder replaces the stored one (logged as `link_updated`),
since Claude Code finds a conversation to resume by its folder. The `label` says what the session does
("Implementing #107", "Planning #107", "Orchestrating #107" for an epic; see [Names](#names)); linking again with a
different label renames the session (also logged as `link_updated`). Linked again from another machine, or another install
of the same one, a session or T3 thread goes to that machine, logged the same way; a link that names none leaves it. The id must be a UUID and the folder an
absolute path, with trailing separators dropped (`AgentSessionRef`). The board links sessions it starts itself, such as Sail's headless runs, through
`services.links.add` with the same input; their folder can be a worktree outside the project.

Agents are told this in four places: the `link` tool's description and the server instructions, the hand-off and
planning prompts, the results of `set_plan` and `move_task` to `in_progress`, and `get_task`'s **Missing links**. The
last two come only to an agent on a machine, whose calls its runner passes on: an agent that calls Cortex itself has
no session or thread the board could open ([mcp.md](mcp.md#results)). The session hint in **Missing links** asks only
when the MCP client is Claude Code, Codex, Copilot CLI or Antigravity (`harnessOfClient` in
`apps/server/src/mcp/format.ts`). Codex names itself `codex-mcp-client` in `initialize` and in its User-Agent (checked
on codex-cli 0.166.0), agy `antigravity-client` (agy 1.5.19); the server is stateless, so tool calls read it from the
User-Agent. The runner reads it so and sends it with each call it passes on (`CallToolParams.client`), since the call
reaches Cortex as the machine's. The shipped skill
and `AGENTS.md` snippet say the same.

### How an agent links itself

Every host's lookups and link call are in one registry, `SELF_LINK_HOSTS` in `packages/contracts/src/selfLink.ts`: T3
Code plus one entry per `AGENT_HARNESSES` harness. Prompts, hints and tool descriptions are built from it, and
`skills.test.ts` fails if the skill files disagree with it. A new CLI goes in `AGENT_HARNESSES` and reaches every text.
Another kind of host is one more entry in `SELF_LINK_HOSTS`, which the reminder picks up; the prompt lines and the
Missing links hint name T3 Code and the CLIs, so they need it too.

| Host                                         | Tried in order                                                                                                                   | Call                                                                                                                         |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| T3 Code                                      | the `t3_thread_configure` tool with no arguments, then a T3 reference on the conversation's messages that identifies this thread | `link(value: "<thread id>")`; if the board refuses it, `t3_environment_read` and `link(t3Thread: {environmentId, threadId})` |
| Claude Code, Codex, Copilot CLI, Antigravity | the harness's one variable, in the table above (Antigravity inside T3 Code links as T3 Code instead)                             | `link(agentSession: {…}, label)`                                                                                             |
| Anything else                                | a URL for the session or thread, if the host has one                                                                             | `link(value: "<url>", label)`                                                                                                |

- **When.** An agent links when it creates a task it will work on or starts planning or implementing one, not when it only reads,
  notes, triages or moves one. `set_plan` and `move_task` to `in_progress` carry the reminder even when another thread
  or session is linked, as whoever filed the task may have linked theirs. **Missing links** asks only on a task in
  progress. The board never links a session just because it called the board.
- **Environment.** Agents read only the named variable and are told never to list their environment. T3 Code has
  `$T3CODE_THREAD_ID`, deliberately not used: T3's own tool and message references need no shell.
- **A bare thread id is enough.** The board adds the environment and checks the thread exists, on `link` and on the
  `links` of `add_to_backlog`, `create_task` and `create_epic`. A thread it can't place doesn't fail a create: the result
  says it wasn't linked. Where the board can't place a thread (T3 isn't detected, or the thread is in another
  environment), the refusal points the agent at `t3Thread: {environmentId, threadId}`, which the board doesn't check.
- **When nothing works,** the agent says so in its reply, with what it tried, records the same with `add_note`, and
  carries on. It doesn't use `request_attention` for this.
- **Refused values** are repeated in errors only when id-shaped (`rejectedValueText`), so text pasted by mistake stays
  out of logs and transcripts.

Not done: the host passing its identity when the agent connects to MCP, which would spare agents the lookup and could
be added later. Until then the board can't force a link or detect a missing one.

### A link whose machine is gone

A board brought from an old board server, imported or restored keeps the machine each link named, by its instance id. This
server may not have it: a runner set up anew has another id. Nothing would then read the link's status, or open it.
So Cortex asks each machine, once per time it connects, about the links with no status whose machine it doesn't have
(`fleet/cortex/linkRepair.ts`):

- **Only the machine of the same name** is asked, and this computer's runner also about links that name no machine, which
  a board server's own computer had.
- **Only what it has** changes. `POST /fleet/links/status` with `find: true` says of each session whether its history is
  there (`found`, with its harness, as two may use one id; a run of Sail's says so too, for the harness it recorded), as one that never was reads as not running too; a T3 thread is there when its T3 Code answers for it, and is the environment the link names (`environmentId`).
  The link then names that machine and gets the status. The rest stay as they were.
- **The status is stored as the machine says it.** One that says an agent works is read again until it doesn't, whatever
  its task's status (`links.namingMachine`), so it can't say so for good.
- A machine that couldn't be asked, or whose T3 Code couldn't, is asked again after ten minutes, and all of them after a
  restore, of the board or of single tasks (`restored`).

### Live status

A session's status is read from the harnesses' own files on the computer it runs on, and stored as the link's
snapshot. A changed snapshot reaches browsers as `task.upserted`, as PR and T3 thread state do. Cortex has no such
files: it asks each connected machine, after each read of it, for the status of the sessions and T3 threads linked to
the tasks that run there, and to epics and Planned tasks by the machine each link names (`readLinksThere` in `fleet/cortex/sync.ts`, `POST /fleet/links/status`,
`LinkStatusRequest`), and the machine reads them with the reader below (`agentSessions.statusOf`). A session or thread
linked again on another machine loses the status read on the one before, whose late answer is dropped too
(`forgetStatus` in `services/links.ts`): nothing may ever read it on the new one, and it would say it works for good. The poller in
`agentSessions.ts`, which reads them every 20 seconds for the links a server keeps itself while a browser is
connected, doesn't run on Cortex.

A Planned task is asked about wherever its links are, as an agent that planned it links itself while no machine holds
the task, and Start planned waits until it is known to be done ([sail.md](sail.md#start-planned-tasks-which-agents-count)).
Once the task leaves Planned such a link is still read until it is no longer busy, so it never says so for good.

A poll that fails, finds no links or takes longer than 30 seconds (a hung PowerShell, a stalled disk) never
stops the next one. Don't reset the in-flight guard from inside the async function that is being guarded:
with nothing to await, it runs before the guard is assigned and leaves it set for good, which once stopped
polling until the server restarted.

| Status        | Shown as             | Claude Code                                                  | Copilot CLI                                                | Antigravity                                                                           | Codex                                             |
| ------------- | -------------------- | ------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `busy`        | Working              | a live `sessions/<pid>.json` says `busy`                     |                                                            | locked, and the summary says `RUNNING`, `BUSY` or `CANCELING`                         | locked, and the last turn in its log hasn't ended |
| `idle`        | Idle                 | it says `idle`                                               |                                                            | locked, and the summary says `IDLE`                                                   | locked, and the last turn in its log has ended    |
| `input`       | Waiting for input    |                                                              |                                                            | locked, and an `ask_question` step waits on the user                                  |                                                   |
| `approval`    | Waiting for approval |                                                              |                                                            | locked, and another tool's step waits for permission                                  |                                                   |
| `running`     | Open                 | it says something else                                       | a live process holds `session-state/<id>/inuse.<pid>.lock` | a lock is held on `presence/<id>.lock`, and agy's SQLite files don't read as expected | locked, and its log doesn't say, or another thread may be at work for it |
| `not_running` | Not running          | no live file for the session                                 | no live lock, or no session folder                         | no lock held on it, or no such file                                                   | no lock held on it, or no such file               |
| `unknown`     | Status unknown       | no `sessions` folder, or a live process's file can't be read | no `session-state` folder                                  | no `presence` folder, Windows, a failed read, or a conversation the Antigravity app keeps | no `thread-writer-locks` folder, Windows, or a failed read |
| `finished`    | Finished 5m ago      | a Sail run's session whose run ended well              |                                                            |                                                                                       |                                                   |
| `failed`      | Failed 5m ago        | a Sail run's session whose run failed                  |                                                            |                                                                                       |                                                   |

- Claude Code's folder is `$CLAUDE_CONFIG_DIR`, else `~/.claude`; Copilot's is `$COPILOT_HOME`, else
  `~/.copilot`; Antigravity's CLI's is `~/.gemini/antigravity-cli` (agy ignores `GEMINI_HOME`; `~/.gemini/antigravity`
  is the app's); Codex's is `$CODEX_HOME`, else `~/.codex` (`SessionDirs.codexHome`). No format is documented, so anything unexpected reads as unknown rather than a guess.
- agy makes `presence/<id>.lock` when a conversation opens and leaves the empty file behind when it exits, so the
  file says nothing; agy holds a lock on it (a FLOCK under its own pid) while the conversation is open (agy 1.5.19).
- Who holds a lock is read once a poll for both CLIs (`ProcessProbe.lockHolders`, which is given the lock files), and not
  at all when no session of theirs is linked:
  - **Linux**: `/proc/locks`. It keeps the locks whose holder's `/proc/<pid>/comm` starts with the CLI's name (`agy`,
    `codex`) and matches the file by inode but not device: `/proc/locks` names the filesystem's device, which on btrfs
    isn't the one `stat` gives, so the holder's name is what keeps another program's lock on a same-numbered file
    elsewhere out.
  - **macOS** (`integrations/agents/macProcesses.ts`): one `lsof -F pn -- <files>`, matched by the file's real path, so
    the holder's name doesn't matter (agy's process is `antigravity` there). `lsof` says who has a file open, not who
    locks it; both CLIs keep theirs open only while they hold the lock. The board never tries the lock itself, as the CLI
    could be refused its own session in that moment. `lsof` exits with 1 whenever one of the files isn't open, so that is
    an answer. Files that aren't there are left out first: asked only about such, `lsof` fails. A call that takes over 5
    seconds, or ends any other way, leaves these sessions `unknown`, never `not_running`, and no other is started while a
    hung one is still there. The reason is in the runner's log, once until it changes or a read works again.
  - The lock files' folders are looked up without holding the runner (`integrations/agents/lockReads.ts`), for 5 seconds at
    most and one at a time, as a CLI's home may be on a drive that doesn't answer. Only a folder or file that isn't there
    means nobody has it open: one that can't be read leaves its sessions `unknown`.
  - **Windows** has nothing the board reads yet, so these sessions are `unknown` there (#187).
- While agy holds the lock, `readAntigravityState` (`integrations/agents/antigravityState.ts`) says what the conversation is
  doing from agy's SQLite files, opened read-only with a busy timeout and never written. It reads them only then: a
  killed agy (SIGKILL) leaves `RUNNING` and a waiting step behind, with `killed` still 0. Checked on agy 1.5.20:
  - `conversation_summaries.db`, table `conversation_summaries`, column `status` for the row with the conversation's
    id: `CASCADE_RUN_STATUS_RUNNING` from about half a second after a prompt until the turn ends, then
    `CASCADE_RUN_STATUS_IDLE`. `BUSY` and `CANCELING` are in agy's enum but weren't seen.
  - `conversations/<id>.db`, table `steps(idx, step_type, status, step_payload, …)`. A tool step that waits on the
    user has `status` 9 (`CORTEX_STEP_STATUS_WAITING`), both for a question (`ask_question`) and for a tool permission
    prompt, while the summary says `RUNNING`. The newest such step counts while the summary says a turn runs, unless a
    user-input step (`step_type` 14) comes after it: under an idle summary it was left by a killed agy.
  - `step_payload` is protobuf: field 5 is the step's metadata, in which field 1 is when the step began (a Timestamp)
    and field 4 the tool call, whose field 2 is the tool's name. `ask_question` → `input`, any other tool →
    `approval`; the step's start is the snapshot's `lastActivityAt`, which tells one wait from the next.
  - Anything else (a missing file, table or row, a status not listed, a payload that doesn't parse) leaves it at
    `running`.
- Codex keeps `thread-writer-locks/<thread id>.lock`, and whichever Codex process has the thread loaded holds a lock
  on it; another writer is refused with "thread … already has an active writer". The interactive CLI holds it (a
  FLOCK under its own pid) for as long as it is open, through turns and idle alike, and deletes the file when it exits
  (codex-cli 0.172.0); `codex exec`, the shared app-server service (`codex app-server daemon`, which keeps a thread
  locked while it has it loaded, even after `thread/unsubscribe`) and the ChatGPT app's bundled Codex hold it too,
  and have left the file behind. So the lock (on `thread-writer-locks/<id>.lock`) means a Codex process has the thread
  open, never whether a turn is going. Every holder seen is named `codex`. The board reads the
  locks with agy's, all the threads' at once. `.coordination.lock` in the same folder is no thread's.
- While the lock is held, `createCodexTurnReader` (`integrations/agents/codexState.ts`) says whether a turn is going, from
  the thread's session log (`sessions/<date>/rollout-*-<id>.jsonl`, the file its [usage](token-usage.md) is read from).
  Checked on codex-cli 0.180.0. Each turn writes an `event_msg` line as it begins (`task_started`) and as it ends
  (`task_complete`, or `turn_aborted` when it was stopped), so the last of them says `busy` or `idle`. It reads only the
  end of the file, then only what was added, and nothing while the file is unchanged, as this runs on every poll. A log
  that isn't found, can't be read or has no such line leaves the session at `running`. So does a damaged line after the
  last end of a turn, which may have begun another. A turn that began before the process that has the thread now started was cut off with
  an earlier one (a kill, a reboot), so it leaves the session at `running` rather than `busy`.
- A Codex subagent is a thread of its own in the same process, with its own lock and log, and goes on working after its
  parent's turn has ended. So a session that would read `idle` reads `running` while another thread of its process may be
  at work for it (`worksBeside`). The process has other threads too: the shared app-server service has every terminal's,
  and the interactive CLI opens a second one as it starts, which never gets a log (in the shared service on Linux; on
  macOS with `--no-daemon` too), as does a subagent there, so spawning one shows the service's other sessions as `running`
  for that thread's first minute. Sail starts a planned task by this status, so what can't be told counts as at work:

  | The other thread                                                                             | Keeps the session from `idle`    |
  | -------------------------------------------------------------------------------------------- | -------------------------------- |
  | its last turn has ended                                                                      | no                               |
  | the user began it, or it belongs to another session                                          | no                               |
  | it has no log: Codex writes that at a thread's first turn                                    | for its first minute (`FIRST_TURN_MS`), by its lock file's age |
  | it has the same root thread, or was spawned by the session or is attached to it              | yes                              |
  | it isn't the user's and names no parent, as the subagents T3 Code starts                     | yes                              |
  | it was spawned by, or below, a thread that one of the two rows above is about, whose own turn may be over | yes |
  | its first line, or that of a thread above it, can't be read, or its log may be where the board couldn't look, or compressed | yes                              |

  Which it is comes from the first line of its log, a `session_meta` (`CodexTurnReader.family`; checked on 0.180.0):
  `session_id` is the root thread's id, `parent_thread_id` (also under `source.subagent.thread_spawn`) the thread that
  spawned it, `forked_from_id` with `attached_thread` the one it is attached to, and `thread_source` is `user` for one the
  user began. Only the first line counts, as a subagent's log goes on with a copy of its parent's.
- T3 Code runs its Codex threads through a `codex app-server` of its own, which holds a thread's lock while it has
  the thread loaded. When a holder's parent, or its parent's, and so on, is T3 Code (`ProcessProbe.about`: named
  `t3code` in `/proc` on Linux; `t3`, or `T3 Code (…)` for the desktop app, in one `ps` call on macOS), the session has `inApp`, so the card says Running in T3 and Open in
  terminal offers the thread. That is right even when the conversation is long over: Codex refuses a second writer,
  so `codex resume` in a terminal couldn't take the thread while T3 Code has it. A thread open in the ChatGPT app
  reads without `inApp`, which means inside T3 Code.
- A pid counts only while `process.kill(pid, 0)` finds it. Claude Code removes its file on a clean exit; after
  a crash the file stays and the pid can be reused. On Windows `procStart` is the process's creation time as a
  FILETIME, compared with `Get-Process`'s start time in one PowerShell call for all pids, cached for five
  minutes per pid. Elsewhere the reuse check is skipped.
- **Sail's headless sessions** take their state from the run that made them (`sail_runs.session_id`),
  not from the files: `busy` while the run is queued or running, then `finished` or `failed` with `endedAt`,
  the time the run ended. Once it ended, a live process for the session (someone resumed it in a terminal)
  shows its own status instead, so opening it still warns. The runner refreshes the link as it adds it,
  and the engine as the run ends, rather than waiting for the poll. Opening and forking work on a
  finished or failed session as on a stopped one. Sail has no terminal runner: an automation still set to `terminal`
  runs headless ([Sail](sail.md#headless-drivers)).
- **An Antigravity edit run** (`agy acp`, checked on agy 1.5.24, #327) needs the run's state most: agy's summary flips
  between `RUNNING` and `IDLE` all through a turn (idle for as long as a shell command runs), and `agy acp` makes no
  `presence/<id>.lock` at all, so the files would read Idle or not running while it works. Watched on a four-minute
  run, a timeout, a killed agy and a board restart: Working throughout, then Finished or Failed, with no agy process
  left behind. A conversation reopened later with `agy --conversation` holds the lock as usual and shows its own
  status.
- `inApp` is set when Claude Code's `entrypoint` is `t3-code` (T3 Code, seen with Claude Code 2.1.358) or starts with
  `sdk` (the Agent SDK, as which T3 Code's read before, and `claude -p`), not for `cli` or `claude-desktop`; and for a
  Codex thread whose lock a process under T3 Code holds.
- A session that ran on a connected machine has that machine in its link (`ref.machine`: instance id and name),
  set by the machine as it starts the session, or by `link` passed on from a runner. Its files are there, so the
  board never reads it: the machine answers for it, as above. **Open on <machine>** opens it there, in tmux
  ([Started by a cloud board](#started-by-a-cloud-board)). Once the machine's hold on the task ends, nothing reports
  the session any more, so one that still said it runs becomes `unknown` (`forgetMachineSessions` in
  `services/machines/holds.ts`); it would otherwise say Running for good. On a Planned task, whose planning chat may be
  over, one at its prompt stays `idle`, and an app's that only said it is open becomes `idle` too, heard from nobody.
- The task panel names the machine on the rows of a session or T3 thread that has one, in words on its small
  line ("on Engine"). A session row adds the folder it runs in; a T3 thread's link carries no folder, so its row
  names only the machine. A machine's thread offers only Open in T3 Code: the browser link is
  built from the board's own T3 origin, which isn't the machine's, so `t3LinkTargets` leaves it out.

### Opening a session

**Open on <machine>** posts to `/api/links/:id/resume` with a mode (`resume` or `fork`) and `force`. Cortex asks the
session's machine to open it ([Started by a cloud board](#started-by-a-cloud-board)), and refuses a fork with
`NEEDS_RUNNER` and a pointer to copy its command. A session with no machine has no open item, only its copy command.

A server with a terminal of its own (not Cortex: `resume` in `agentSessions.ts`) re-reads the link, checks the folder
still exists, reads the status afresh, and:

- for a running session the board started in a named Windows Terminal window (the link's `window`), while the
  terminal setting is still Windows Terminal, runs `wt -w <window> focus-tab -t 0` and answers
  `{launched: true, focused: true}`: the window comes back to the front on its first tab. If that can't start, or
  the terminal is another one, it is treated like any running session:
- answers **409** with the snapshot when the session is running and the mode is `resume` without `force`.
  The web app then asks: **Fork** (Claude Code, recommended), **Open anyway**, Cancel, and **Open T3 thread**
  when the session runs inside T3 Code and the task has a thread;
- otherwise starts the terminal and answers `{launched, command, error}`. When the terminal won't start,
  `launched` is false and `command` is what to paste instead; the web app shows it in a toast with **Copy
  command**.

**Copy resume command** (`GET /api/links/:id/resume-command`) gives `cd <folder>` and the resume command. On Cortex it
is quoted for `sh`, to run on the computer the session ran on, and for a session the machine started in tmux it is
`tmux attach -t <name>` (**Copy attach command**); a server with a terminal quotes it for the shell its terminal
setting opens.

### The terminal

Cortex has no terminal: `GET /api/terminal` answers `NEEDS_RUNNER`, and the Terminal settings section went with the
board role. The launcher stays in `integrations/terminal.ts`, with the `terminal` setting (machine-only, not in backups) that
picks where sessions open:

| Setting                            | Runs                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Automatic, Windows                 | Windows Terminal's default profile, else a Command Prompt window                                                                                                   |
| Automatic, macOS                   | Terminal, through `osascript`                                                                                                                                      |
| Automatic, Linux                   | the first of `x-terminal-emulator`, `gnome-terminal`, `konsole`, `xfce4-terminal`, `xterm`, running `bash -c 'cd <folder> && <command>; exec bash'`                |
| A Windows Terminal profile         | `wt -w 0 new-tab -p <guid> -d <folder> <shell> …` (`-w new` with **Open in: New window**)                                                                          |
| Command Prompt, Windows PowerShell | a console window through `cmd /c start`                                                                                                                            |
| Custom command                     | the template, with `{cwd}` (quoted) and `{command}`, run by cmd on Windows and sh elsewhere. On Windows a folder containing `%` is refused, as cmd would expand it |

**Open in** (`terminalOpenIn`, machine-only; shown on Windows for Automatic and Windows Terminal profiles) is
a new tab in the last window (default) or a new window. `-w 0` is Windows Terminal's most recently used
window, and it starts a window itself when none is open. It doesn't apply to Command Prompt, PowerShell, macOS,
Linux or custom commands.

Windows Terminal's settings are read from the Store, Preview and unpackaged locations, with comments and
trailing commas allowed. A profile's shell comes from its `commandline` (or its `source` for PowerShell 7
and Git Bash), and the command runs inside that shell so the window stays open after the session exits:
bash `-l -i -c '<cmd>; exec bash'`, cmd `/k`, PowerShell `-NoExit -Command`. Windows Terminal splits its own
command line on `;`, quotes or not, so every `;` is passed as `\;`. A profile we can't drive (WSL, Azure
Cloud Shell) keeps its look and runs cmd.

The rules for starting processes are in [ADR 0009](../decisions/0009-board-starts-local-processes.md) and, for new
sessions, [ADR 0010](../decisions/0010-board-starts-new-sessions.md).

### Providers and detection

A provider (T3 Code, Claude Code, Codex, GitHub Copilot, Antigravity: `PROVIDERS` in `packages/contracts/src/providers/providers.ts`) is
opt-in, and the `providers` setting keeps `{ id, enabled, cliPath }` for each one added. **Settings → Providers** lists the offered ones (`ProvidersSection`), each with its switch: the agents the machines use for the
board's tasks. Each CLI, its path and its login are the machine's own: the picked provider shows a row per machine with its CLI
(found, version, signed in, a path set for that machine) and its [board access](mcp.md#board-access), and a machine's status
under Settings → Cortex says which are ready ([Fleet](fleet.md#status-and-logins)). A
provider that isn't added, or is switched off, shows nowhere else: not in the plan dialogs and T3 menus
(`canStartProjectT3Thread`), the Models page's columns, or the model pickers' provider tabs. A provider the board
doesn't offer (`ProviderInfo.offered`, false for GitHub Copilot until it has been tested end to end,
[ADR 0022](../decisions/0022-every-offered-provider-runs-every-operation.md)) can't be switched on: the list leaves it
out (`OFFERED_PROVIDERS`), the settings route refuses adding it or switching it on, a stored entry reads as off, and
every list of harnesses (`OFFERED_HARNESSES`: headless, launchable, self-link hosts, machine readiness) leaves it out. Its CLI check, driver, usage reader and existing session links stay. Sessions
and threads already linked to tasks still open whatever the list says. `harnessCliSetting` reads a CLI provider's
path from the list (none looks the CLI's name up on PATH); the board reviewer, issue import, the settings Ask, new
sessions, resumes and headless runs all use it. See [ADR 0011](../decisions/0011-opt-in-providers.md).

`GET /api/providers` (`createProviders` in `integrations/agents/providers.ts`) is where a server detects them on its own
computer, for every provider whether added or not. On Cortex, which has no computer of its own to check, it answers
from the machines' reports: each provider as the first machine that found its CLI has it, else the first one's. The
cards read the reports themselves (`GET /api/fleet/providers`, [Plan limits](plan-limits.md#each-machines-report)),
which is this same answer, read on each machine. Per provider it returns:

- `cli`: the configured path (else the name on PATH) resolved, its version, or why it isn't usable. Null for T3 Code.
- `mcp`: whether an entry with the board's MCP URL exists, its name and scope, and whether the harness says it
  connects (`connected` is null when it can't tell). Null for T3 Code.
- `t3`: T3 Code's live status (detected, origin, label, `liveStatus`) and whether a token is saved.
- `models`: what the models scan (`agentModels.ts`) found, only for the CLI providers while added and on,
  since scanning starts the CLI.

`?parts=cli` answers with the CLI checks and T3 Code only, so a caller needn't wait on `claude mcp list` or a model
scan. The CLI checks are current for a minute, keyed by their paths, and shared by both answers; the MCP and model
checks are current for a minute, keyed by the enabled providers and the board's URL. The boards on one runner
[share them](fleet.md#one-machine-many-boards).

Nobody waits for a check just because an answer expired (`staleCache.ts`): the old one is returned at once while one new
check runs behind it, and if that finds something else the server publishes `providers.changed`, so open pages read it
again. `checkedAt` is when the returned check ran. A caller does wait when there is no answer yet, when the key changed
(a new CLI path, a provider switched on) and for `?refresh=1` (Re-check), which runs its own check rather than take one
already running behind an old answer. So does a runner deciding whether a T3 Code thread could reach the board
(`providers.current()`), which must not act on an expired answer. A check that throws leaves the old answer, and the next call tries again. With the
pollers on, a server other than Cortex checks everything once, 5 seconds after it starts, including the models of the
added providers that are on. T3 Code's part is never cached: a plain read returns the integration's last status (the
timer looks every minute), while a re-check also runs a full T3 check first (`t3.test()`: discovery, then a live
poll), alongside the CLI checks, so a T3 started after the server shows up at once. A change to the list publishes
`providers.changed`, which updates the settings cache in every window.

The MCP entry is found by URL, not name: `sameMcpUrl` treats `localhost`, `127.0.0.1` and `[::1]` as one host, compares
the port and path, and ignores a trailing slash and the query (which may carry a token). Claude Code is asked with
`claude mcp list` (and `mcp get` for the scope), run from the home folder, which doesn't list servers added to one
project (local scope), so `~/.claude.json` is also read for those (reported as local scope, with a hint to use
`--scope user`); if the CLI fails or times out, that file is all there is. Copilot CLI has no such command, so `~/.copilot/mcp-config.json` (or
`$COPILOT_HOME/mcp-config.json`) is read, and for Codex `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`):
`codexMcpEntries` reads only its `[mcp_servers.<name>]` headers and their `url` lines. Antigravity's is
`~/.gemini/config/mcp_config.json` (agy writes `mcpServers.<name>.serverUrl`). `GEMINI_HOME` is not followed: agy 1.5.19
wrote its `mcp add` entry to `~/.gemini` with it set elsewhere, and T3 Code points it at a private copy of its own. An
empty or missing file is nothing set up yet. The board never
writes it. Config files are only read for
server names and `url` strings, never headers or env, and no URL or token is put in the result.

#### Antigravity in T3 Code

T3 Code runs Antigravity with a private `GEMINI_HOME` per profile (`<T3 home>/userdata/providers/antigravity/<hash>/`)
and, on each launch, links the user's `~/.gemini/config/skills` and `~/.gemini/antigravity-cli/skills` into it. A regular
file at either link path makes that fail on every launch with only a logged warning (t3code #45309), so the board skills
never reach Antigravity threads in T3. On each runner, `t3AntigravityLinks.ts` finds such files for its readiness
(`t3:antigravity-links` in `/fleet/status`, only where T3 Code has an Antigravity profile, read afresh at each status, outside the minute's cache: it is a few
`lstat`s), and the machine's status shows "T3 Code's skill links are broken" with a
**Repair** that runs the runner's own `t3.antigravity-links.repair` operation
([fixing from the board](fleet.md#fixing-from-the-board)). There is no route for it on any server.

It is the one place the board touches T3's private folder, which holds Antigravity's sign-in, so it is kept narrow:

- Only the two folder links are looked at, with `lstat`; a regular file's first 8 bytes are read for the `IntxLNK`
  magic, only to say what it is. No other file in the profile is opened.
- A path is flagged only while its target under `~/.gemini` exists: without it T3 skips the link anyway.
- The repair takes no arguments from the board: the runner finds the broken links itself, and for each one, a profile
  hash and a path from the fixed list (never a free path), checks again that a regular file is there and its target
  exists, and unlinks it. It never deletes folders or links, and never makes the link:
  T3 does on its next Antigravity launch.
- The file links T3 also makes (`AGENTS.md`, `GEMINI.md`, `config/skills.json`) aren't checked: T3's fix keeps a
  regular file there as the profile's own copy, and removes any regular file at the folder links, which is the rule
  this follows.

The page saves the list with `useUpdateProviders`: each change is a function applied to the cached list when it is made,
which already holds the edits not yet saved (settings writes are optimistic, [live-sync](live-sync.md#mutations)), and
the saves reach the server in order, so two quick switches can't undo each other.

**Upgrading.** Migration `040_providers_settings` seeds the list from what an install already uses: a CLI path set, the
T3 token, the board reviewer on, a tier or custom model with a model (or headless runs) for a provider, and sessions or
T3 threads linked to tasks. It moves `headlessReviewCli`, `codexCli` and `copilotCli` into `cliPath`. What only the
machine can tell is left to `seedFromDetection`, which runs once after start-up on an install that had data, on any
server but Cortex (the migration leaves a `providersDetectSeed` marker): it adds providers whose MCP entry is registered, and those whose
hand-off entry the menus showed (the entry on and the CLI found).

### Starting a session

The hand-off menu on a card and in the panel offers **New Claude Code session…**, **New Codex session…**, **New
Copilot CLI session…** and **New Antigravity session…** on any open task, and on an epic (finished ones too), for each
offered CLI whose hand-off entry is on (`handoffMenus`). The session runs on the task's machine
([Started by a cloud board](#started-by-a-cloud-board)), so a CLI is greyed out, with the reason and a link to the
machine's settings, only when the machine's checks say it can't open there (`heldHandoffClis`, `cliSessionAvailability`);
what isn't known for sure is offered, for the start's own check ([ready for](fleet.md#ready-for)). A task on no
machine answers `NEEDS_RUNNER`, "Choose a connected machine under Run on first". The dialog
(`SessionLaunchDialog`) reads `GET /api/tasks/:id/session-launch-options` (CLIs, the project folder, its branches and
default branch, all as the machine has them; each CLI's model for the task's model, which model that is and what
picked it (a label's custom model, else the tier: `resolveTaskModel`)) and
offers:

- the hand-off prompt, editable, with the [planning menu](agent-handoff.md#planning-quick-plan-and-plan-with-me) swapping the work and planning prompts. It is the prompt
  with `linkedSession` and `sessionHarness`: the agent is told the board linked the session (`startedSessionLine`), or,
  for Codex and Antigravity, to link it itself (`selfLinkLine`: `link(agentSession: {harness: "codex", sessionId:
$CODEX_THREAD_ID, cwd}, label)`, or `"antigravity"` and `$ANTIGRAVITY_CONVERSATION_ID`, with the label the board would
  have given it), and has no suggested-model line. An epic's
  is the orchestrating prompt (mode `orchestrate`, session label "Orchestrating #N") with no planning menu, and
  the server refuses a mode that doesn't fit the task (`handoffModeError`);
- a model, filled in from **Settings → Models** (the custom model's or the tier's `cli[harness]`) for a work prompt; **Default
  model**, and planning, use the CLI's default. It is the shared model picker locked to the CLI (`CliModelPicker` in
  `components/models/`, with `defaultLabel`); a name it doesn't list can be typed. It lists the models the CLI's scan
  found on the machines (`GET /api/agent-models`, [Choosing a CLI's model](#choosing-a-clis-model)); one only some
  machines list says **Only on** and names them. Model names are `CliModel`: letters, digits and `. : @ / [ ] -`;
- an effort next to it (`--effort` for Claude Code and Antigravity, `-c model_reasoning_effort=<level>` for Codex,
  `--reasoning-effort` for Copilot CLI; `CliEffortMenu`), filled in
  from the same model's `cliEffort[harness]` (`options.efforts`) and followed by the planning menu like the model. It
  offers the levels the scan lists for the model, else the CLI's own (`CLI_EFFORTS`), or "Default effort", which passes
  no flag; a model that takes no effort hides it, and picking a model that doesn't take the chosen level resets it to
  the default;
- permissions, a pill after the planning menu (`SessionPermissionsPicker`):
  **Your CLI's settings** (`default`, no flag: the CLI asks as its user set it up) or **Bypass** (`bypass`, every
  command and edit runs without asking). Bypass is the CLI's own flag: `--dangerously-skip-permissions` for Claude
  Code and Antigravity, `--dangerously-bypass-approvals-and-sandbox` for Codex, `--allow-all-tools` for Copilot CLI
  (`bypassFlags`; it approves tools, but Copilot may still ask before a path outside the folder or a URL: `--allow-all`
  / `--yolo` would cover those too, and wait until a Copilot version is checked). Antigravity's flag rather than `--settings '{"toolPermission":"always-proceed"}'`, since quotes
  don't survive Command Prompt or the machine's tmux script. The last pick for each CLI is remembered in the browser
  (`useSessionPermissions`, `storageKey("session-permissions")`), so a dialog opens on it; anything else opens on the
  CLI's own settings, so nothing changes for anyone who doesn't pick. Bypass tints the pill in the warning colour, and
  in the project's checkout (**This checkout**) a warning under the composer says the session
  edits the folder you work in without asking. A custom hand-off started straight from the menu sends no
  `permissions` and runs on the CLI's settings. An **Auto** mode waits until each CLI's own auto mode has been checked;
- **New worktree** from a branch, or **This checkout** (the project's checkout on the machine). The branch starts on
  the task's integration branch when its epic delivers through one (origin's copy first, as the T3 dialog does), else
  origin's copy of the default branch, as Sail's worktrees start from it. The branch picker is the T3 dialog's, with
  the task's own branches pinned above the full list ([agent-handoff.md](agent-handoff.md#the-tasks-branches)).

A session on a machine takes no images, no task worktree and no PR branch: `machineWorkspace` in `sessionLaunch.ts`
refuses them ("Images can't go with a session on engine yet…"), since the CLI there can't open a path of the board's,
and the dialog has no image button. So **Fix in →** on a PR ([GitHub PRs](github-prs.md#fixing-a-pr-by-hand)), which
works on the PR's own branch (`workspace: {mode: "pr_branch", branch}`), can't start a CLI session today.

It loads like the T3 dialog (see [agent-handoff.md](agent-handoff.md#the-launch-dialog)): the prompt can be edited at
once while the model, effort and workspace controls show skeletons; the choices follow a refresh of the options until
the user picks one; opening the hand-off menu prefetches the options, and they stay cached for 30 seconds.

`POST /api/tasks/:id/sessions` then has the machine make the folder and start the CLI there
([Started by a cloud board](#started-by-a-cloud-board)). The CLI's command line (`newSessionArgv`) is
`claude [--model m] [bypass flag] [--effort e] --session-id <uuid> --name "Implementing #N" -- <prompt>` (`--` so a
prompt starting with `-` isn't read as an option), or Copilot's
`copilot [--model m] [--reasoning-effort e] --session-id <uuid> --name … -i <prompt>`, with a session id the board
picks, or Codex's `codex [--model m] [-c model_reasoning_effort=e] -- <prompt>`, which takes neither an id nor a
name, or Antigravity's `agy [--model m] [--effort e] -i=<prompt>`, which takes neither either. agy's parser reads
`-i --continue` (or `-i "- item"`) as a flag, so the prompt is fused to `-i=` (agy 1.5.19's own advice).

The machine answers the session it started, and Cortex links it (label "Implementing #N", "Planning #N" or, for an
epic, "Orchestrating #N"). A Codex or Antigravity session isn't linked here (`linkId` is null): the board has no id for
it. Its prompt and the fix prompt (`GET /api/links/:id/fix?harness=codex`) tell it to link itself with
`$CODEX_THREAD_ID` (or `$ANTIGRAVITY_CONVERSATION_ID`), under the same label, and the dialog and the toast say so. The
launcher doesn't try to find the id afterwards: Codex's rollout files would have to be matched by folder and time,
which two sessions in one folder would get wrong, and the agent's own link is the one the other harnesses rely on too.
So a Codex session shows on the card once its agent has linked it.

A lane's **Plan tasks…** starts one session for several tasks, on a machine picked for it
([agent-handoff.md](agent-handoff.md#plan-tasks-several-tasks-at-once)). It hands none of them over, and is linked to each.

A [custom hand-off](agent-handoff.md#custom-hand-offs) starts a session the same way, from its dialog or without it.
Its session is labelled "<hand-off> on #N" (`StartSessionInput.label`, which replaces the mode's label). A session that links itself (Codex)
does so under the hand-off's name there too.

A task no machine holds, and none is set to run on, has nowhere to start: `start` and `options` in `sessionLaunch.ts`
refuse it ("No machine holds #N…"), and moving a task to Cortex itself is refused (`moveThenLaunch` in
`fleet/cortex/launchOn.ts`).

### On a machine

Every session the board starts runs on a connected machine, in tmux there, so it keeps going when nobody is attached;
[Started by a cloud board](#started-by-a-cloud-board) says how it starts and opens again. What any session there has
(`integrations/remoteTerminal.ts`, `fleet/runner/runnerInteractive.ts`):

- **The tmux session's name** is `<brand>-<12 hex of an id>` (`tmuxSessionName`): the session's id, or for one that
  picks its own id (Codex) the launch's. The machine records it on the link (`ref.tmux`): on the session it answers
  for a board-started session, and, for one that links itself, on that link (`terminalFor` in
  `runnerInteractive.ts`). Opening it again uses it, else the name from the session's id.
- **A session that links itself** is found by a launch token: the board makes one per terminal (`LaunchToken`), sends
  it with `POST /fleet/sessions` (`launch`), and puts it in the prompt's link call, inside `agentSession` (`selfLinkLine`, or
  `withLaunchToken` in a prompt the user rewrote). The `link` tool takes it only there, and the machine
  gives the link that terminal: once, and only for the same task and CLI. A session that plans several tasks gets it once for
  each of them, and only the session that used the token first. A machine without the `launchTokens`
  capability is sent none. A link with no token is matched only as a marked fallback: exactly one terminal waiting for
  that CLI and folder, opened in the last 10 minutes, for a session id the machine has no link for yet (so a session
  linking itself again can't take a new one's terminal). Otherwise the link names no terminal, and opening it resumes
  the session by its id.
- **MCP.** A machine set up only as a runner may have no registration for its own MCP server, so the CLI is given it
  on the command line, as headless runs there are (`ownMcpArgs`, `ownMcpConfig`): Claude Code's `--mcp-config` and
  Codex's `-c mcp_servers.<id>.url`, at the runner's own MCP address. Copilot CLI relies on the user's config there.
  The user's own entries for a board are switched off, so the session has one board
  ([MCP](mcp.md#connector-names)): Claude Code always loses the tools of the suggested names, and both CLIs those of
  the entries the machine's own config has for a board (`otherBoardsIn`).
- **The CLI** is the machine's own, found on a login shell's `PATH` there (with `~/.local/bin`, `~/bin`,
  `~/.npm-global/bin`, `/opt/homebrew/bin` and `/usr/local/bin` added, `EXTRA_PATH` in `fleet/runner/checkScript.ts`).
- **The offer of a T3 Code thread.** The web's error toasts for starting a session ("Couldn't start the session",
  `SessionLaunchDialog`) and opening one ("Couldn't open the session", `useSessionActions`) read a `MachineT3Offer`
  (`details: {t3: "offer", machineId}`) through `useT3OfferToast` (`t3OfferAction` in
  `components/sessions/t3Offer.logic.ts`): **Start a T3 Code thread there**, or **Connect T3 Code on <machine>**. The
  server sent it from the SSH launch's check, which is gone, and sends it nowhere now.

Not done: images, a task worktree or a PR's branch for a session on a machine, a session on Windows (no tmux), and
finding again the fork of a CLI that can't be given its id. tmux itself was not run in the tests: the scripts run
against a stand-in `tmux` that answers as one would.

### Started by a cloud board

Cortex, on this computer or in the cloud, has no terminal, so the machine starts the session itself, detached, and
the board says where it is (`startDetachedOnMachine` in `sessionLaunch.ts`, `fleet/runner/detachedSessions.ts`).

- **Which machine:** the one that holds the task, else the one it is set to run on, which is handed the task first, as
  a T3 Code thread is ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)). With neither the hand-off menu says what is
  missing.
- **Only the owner.** Starting one approves the task ([Approval](cortex.md#approval)), so it goes through
  `approvals.start`, and any credential but the owner's browser gets `NEEDS_APPROVAL`.
- **The dialog's options come from the machine:** `POST /fleet/sessions/detached` (`options`, by the board's project
  id, so a task not yet handed over works too) gives the project's folder there, its branches and default base, and
  whether each CLI can start (tmux and the CLI on a login shell's `PATH`; Windows has no tmux). Models, efforts and the
  tier stay the board's settings. A machine that can't answer, or a runner without the `detachedSessions` capability
  (asked to update), turns every CLI off with its reason.
- **The start** (`POST /fleet/sessions` with `MachineSessionRequest.start`: the CLI, model, effort, permissions and
  prompt, and the carried task) checks tmux and the CLI before anything is made, makes a worktree under the machine's
  worktrees folder from origin's copy of the chosen base, or uses its checkout, then runs a self-deleting script that
  holds the prompt with `tmux new-session -d`. The CLI is given the runner's own MCP address. Where the
  runner's server has a token (the desktop app's does), the token stays off the CLI's command line, which any local
  process can read: Codex reads it from `<PREFIX>_BOARD_TOKEN`, which the script sets and unsets once the CLI exits,
  and Claude Code from a `--mcp-config` file only the user can read, which the script writes beside itself and
  removes once the CLI exits, or when the tmux session is killed while it runs. A Ctrl-C is left to the CLI (it
  interrupts a Codex turn): the script traps it as a no-op, so in every `sh`, dash included, it still marks the
  session ended and leaves a shell once the CLI is done. On Linux that runs inside `systemd-run --user --scope
  --collect`, so a tmux server it starts isn't in the runner service's control group and outlives its restarts and
  updates; without a user systemd it starts plainly and logs a warning. The machine keeps no copy of the task
  ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)): it answers the session, and Cortex
  links it; a failure leaves nothing linked. The board's answer is `{detached: {machine, tmux}}` with `command`,
  `tmux attach -t <name>`.
- **Where it is.** Nobody sees a detached session, so the toast says it started on that machine, with **Copy
  command**, to run there or over the user's own SSH. The session's row names the machine and its folder, and its
  status comes from the CLI's own files on the machine, which Cortex asks for ([Live status](#live-status)). An agent
  that stops to ask waits there.
- **Opening it again** (**Open on <machine>**, `openSession`, `POST /fleet/sessions/detached` with `open`): one still
  running in tmux is left as it is (`state: running`); one whose CLI ended is closed and resumed in the same tmux name,
  also after a runner restart. One running outside tmux (a headless run, or one started on the machine) is a
  `CONFLICT`, which opens the running-session warning. A session whose task has no machine, or has one but isn't started (one
  that [planned several](agent-handoff.md#plan-tasks-several-tasks-at-once), say), opens on the machine its link names. Only the owner opens one again. Fork is refused with
  `NEEDS_RUNNER`: it stays a command to paste on the machine. **Copy resume command** gives the `tmux attach` line.
- **A second start** of the same tmux name is a `CONFLICT`, "already running".

### Ending a session

`end(link)` (`integrations/agents/agentSessions.ts`) ends a CLI session's process on the machine it runs on, for
[a task that has to stop there](fleet.md#stopping-a-running-task): it is asked to end, then killed after 5 seconds. The
process is found by what the status reader uses: Claude Code's session file, or who holds the session's lock. A Codex or
Antigravity process counts as the session's only when it runs in the session's folder, as an app's server may have other
sessions open; that folder is read from `/proc` on Linux and with `lsof` on macOS; on Windows, where nothing says who
holds the lock, such a session is taken for not running. On macOS any program may have the file open, so the process's
name has to be the CLI's too (`codex`, or `antigravity` for agy). When macOS couldn't be asked, the session is named as
left instead. A `codex app-server`, told by its arguments, never counts: codex-cli 0.180.0 runs a terminal's thread in a shared
one unless started with `--no-daemon`, and that keeps the folder of whichever CLI started it. Such a session is left. One
that T3 Code or the Agent SDK runs is never ended this way. Nothing in the UI ends a session.

### Names

A session's name is, in order:

1. the link's **label**: what the agent said it does, or what Sail called the run
   ([runners](sail.md#runners));
2. the **title Claude Code keeps** for the session, read by the status reader and stored on the snapshot as
   `title`: the live session file's `name` (`<claudeDir>/sessions/<pid>.json`) unless its `nameSource` is
   `derived` (Claude's own guess from the folder and branch), else the transcript's newest `custom-title`
   (a name the session was given: `--name`, `/rename`), else its newest `ai-title` (what Claude wrote after the
   first exchange). The transcript is `<claudeDir>/projects/<folder>/<id>.jsonl`, found by the session's folder
   (`claudeProjectSlug`) or else by looking in every project folder, and only its start and end are read
   (`integrations/agents/claudeSessionTitle.ts`). A transcript is read again only when its size or time changed. Never
   an LLM call; Copilot CLI has no title;
3. nothing: the web shows "Claude Code session in <folder>".

A T3 thread is the other way round: its title now, on the snapshot, comes before its label. While nobody gave it a label
the board keeps the title there (`keptThreadTitle` in `services/links.ts`), following the thread when it is renamed, so
the name stays when the snapshot doesn't (a backup, a bring). It marks a label it kept so
(`titled` beside the ref in `ref_json`, which a backup carries): one somebody gave is never replaced, also when it reads
the same as the title. In a task with several threads, one with neither shows as
"T3 Code thread" with when it was linked.

`claudeDir` is `$CLAUDE_CONFIG_DIR`, else `~/.claude`. Neither file format is documented, so a title that can't
be read is left out rather than guessed.

### Transcripts

`sessions show` (`get_session_transcript(task, session?, offset?)` over MCP, which [an agent's list leaves out](mcp.md#tools-off-the-list)) lets an agent audit how a task's Claude Code session went: what
it was asked, what it concluded, what it ran and where it went wrong. Only a session linked to the task can be read,
found by the link's id and folder as the title is (`transcriptPath`), never by a path the agent gives. Without
`session` the newest linked session is read and the header names the others; `session` picks another. T3 Code
threads and Copilot CLI sessions aren't covered.

The transcript is condensed to one line per event (`condenseTranscriptFile`): each user message, the assistant's
final text of each turn, each tool call with its name and target (file, command, pattern), tool errors, permission
denials, retries and interruptions. A slash command is logged as `[command]` and a compaction summary as
`[compacted]`, neither counted as a turn, and a command's output is left out. Stopping Claude while a tool waits
rejects the tool too: that is logged as the interruption, not also as a denial. A header gives the turn, tool call,
error and retry counts, the duration and the start and end times (`renderTranscript` in `format.ts`). Long text is
cut, and entries are paged at 20,000 characters (`PAGE_CHARS`); a page names the `offset` of the next entry, and an
offset past the end says so with the number of entries. Each page reads and condenses the file again, with no
cache: a transcript is read a few times while it is audited, and a live session's grows between pages.

Every line is redacted (`redact`): API keys, bearer tokens, PEM and PGP key blocks, values whose name holds a secret
word anywhere in it (`PGPASSWORD=…`, `AWS_SECRET_ACCESS_KEY=…`, an `Authorization` header with any scheme), quoted
values with spaces in full, flags named for a secret and their value (`--password …`), the password after curl's
`-u`, passwords in URLs, pairing codes and long runs of random mixed-case letters and digits, standard base64
included, become `[redacted]`. Code beside a secret name is kept: a type, a call, another name, a number or a path
(`password: string`, `PWD=/home/dev`), and so are long runs made of words (an identifier with a digit, a Claude
project folder). A camelCase or dotted word is kept only beside a name written as code: after a flag, a name in
capitals (`API_TOKEN=…`) or a shell assignment with no spaces (`token=…`) it is redacted, since a short passphrase
looks the same. Text is first cut to four times its limit, so a huge tool output isn't scanned whole, then
redacted, then cut to the limit; a secret the first cut splits is the last run of non-space characters, which is
dropped, or only its last 200 characters when that run is longer (a minified line). The session's label is redacted in the
header and in error messages too. A transcript holds whatever the agent read, and the LLM gateway some users sit
behind kills a session whose messages contain a credential-shaped string.

What is above is the reading the machine with the transcript files does. Cortex has none: it asks the machine the
session ran on (`ref.machine`) for a page (`POST /fleet/transcript`, by session id and folder,
`remoteWork.transcript`), so an agent on any machine reads a session that ran on another. That machine must be
connected, and its owner can refuse with **Share session history**: the board's switch on the Cortex page, or the machine's
own, which only its owner sets there (`share-sessions off`) and Cortex can't turn back on. Both Cortex and the machine
check them ([Fleet](fleet.md#sessions-usage-and-transcripts)). A link that names no machine answers `NOT_FOUND`: it
doesn't record where the session ran, so no runner could read it.

### On the card and in the panel

A card shows one thread or session, the one waiting for the user or else the most recently active
([how it is picked](board-layout.md#links-on-cards)). A session is a chip with the harness's mark and a status mark; its menu (`SessionMenuItems`) has
**Open on <machine>** for a session on a machine, and **Copy resume command**, or **Copy attach command** for one in
tmux, for every session. Fork is offered only from the running-session warning, where Cortex refuses it
([Opening a session](#opening-a-session)). On a task with a T3 thread, a Claude or Codex session that the
thread runs underneath is left off, since it would show twice, and so is one whose status is unknown or stopped. The task panel lists every session by name, with its folder (secondary) and status, in the panel's
Sessions section ([board-layout](board-layout.md#the-sessions-section)); a chip's tooltip shows the name.

Threads and sessions share one set of marks and words, on cards, epic headers and in the panel (`STATUS_LOOK` in
`sessions/statusLook.logic.ts`, drawn by `StatusMark`, and on a badge by `IconWithStatus`): while one is at work a spinner, which on a badge is a tile with a ring round the icon, amber while it waits for the user, and
a grey dot with **Open** for a session only known to be running. A thread that holds for its own subagents says "Waiting on its own
work". When the machine is offline the spinner becomes a grey dot, "Working when last seen" (`useStatusLook`). What counts as at
work for the whole card is in [board-layout](board-layout.md#a-card-an-agent-works-on).

An agy session waiting for input or approval flags its card and is listed under Needs attention, like a T3 thread
that waits (`sessionHealth` maps the two to `waiting`), and the inbox gets a `session_waiting` notification
([notifications](notifications.md)).

Copilot CLI support is unit-tested only.

The tokens a linked session used are read from its transcript into the panel's Usage section and the stats page:
see [token-usage.md](token-usage.md).

## Decisions

- **Status from the harness's files, not from the agent.** The agent can't report that it has exited; the
  files and the pid can.
- **One poll for everything, only while someone is watching.** As for T3 threads, the timer does nothing
  without a connected browser.
- **409 rather than a client-side check.** The server reads the status itself just before launching, so a
  stale card can't reopen a running session silently.
- **Launch from the server.** The browser can't start processes, and the desktop app uses the same route, so
  there is one path to test.

## Alternatives considered

| Option                                                                                                   | Why not chosen                                                                                        |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A `claude://` style URL handler                                                                          | Neither CLI registers one, and it would need installing per machine                                   |
| Reading the transcript files for status (it is read for the title and for `get_session_transcript` only) | Larger and slower than the running-session files, with no pid to check                                |
| Focusing a window that already shows any session                                                         | No reliable way across terminals; only a Windows Terminal window the board named can be found again   |
| Writing the prompt to a file for the session to read                                                     | Neither CLI takes a first prompt from a file, and a pointer prompt reads worse than the prompt itself |

## Choosing a CLI's model

**Settings → Models** picks each tier's (and each custom model's) CLI model, from a list the CLI itself gives
where it can be asked. Cortex has no CLI, so `GET /api/agent-models` there answers from what each connected machine's
scan last found ([Plan limits](plan-limits.md#each-machines-report)): every model any machine lists, once, and on a
model only some of them list, `machines` with their names, which the picker shows as **Only on …** (`modelDetail` in
`choicePicker.logic.ts`). **Rescan models** on the Models page has every connected machine scan again. The rest of
this section is the scan each machine runs. Each cell is the shared model picker ([board-layout.md](board-layout.md#the-model-picker))
locked to the CLI: a button with the CLI's mark, the model's name and its effort opens a searchable list of the
models, each with its name, its value and what the CLI says about it, and the effort column beside it. Search text the
list doesn't have can be used as typed (`claude-opus-5-5`, `sonnet[1m]`; checked as a `CliModel`). A saved model the
scan doesn't list still shows. Beside the cell is a button that clears the model, which means the CLI's default. A
model is saved as soon as it is picked.

`GET /api/agent-models` (`integrations/agents/agentModels.ts`) asks each CLI, and only where a picker needs it, once a CLI's
cell or tab is shown (`useAgentModels`); `GET /api/providers` reuses the same cache for its model counts (for the
providers added and on, `PROVIDERS[id].scansModels`):

- **Claude Code:** `claude -p --input-format stream-json --output-format stream-json --verbose` is given one
  `initialize` control request on stdin, then stdin closes. The CLI answers with `models[]` (`value`, `displayName`,
  `description`, `supportedEffortLevels`) and exits. No prompt is sent, so it costs no tokens; its SessionStart hooks do
  run, which is most of the few seconds a scan takes. The `default` entry is left out, as an empty field already means it.
- **Copilot CLI:** the `model` list in `copilot help config`. It names no models and no per-model efforts, so every
  model offers the CLI's `--reasoning-effort` levels.
- **Antigravity:** `agy models`, one `id<TAB>label` line per model (`parseAntigravityModels`); no per-model efforts,
  so every model offers `agy --effort`'s levels. agy is a PyInstaller bundle that unpacks a whole runtime each time it
  starts, so its list and its `--version` are kept until the binary changes (path and modified time) or a Re-check or
  Rescan asks again, rather than expiring after the usual ten minutes and one minute.
- **Codex:** `codex app-server`, the JSON-RPC server Codex's own clients and T3 Code list models with
  (`integrations/agents/codexAppServer.ts`). One JSON message per line: `initialize` (as the board), the `initialized`
  notification, then `model/list`, following `nextCursor` (at most 20 pages). Each entry's `model` is the `--model`
  value, with `displayName`, `description`, `supportedReasoningEfforts` (levels the board doesn't know are dropped),
  `defaultReasoningEffort` (stored as `defaultEffort`) and `isDefault`, the model Codex runs when given none; hidden
  models are left out, as Codex's picker leaves them out. The server doesn't exit once it has answered, and on codex-cli
  0.166.0 it exits at the end of stdin before answering a request still queued, so stdin stays open until the last page
  is in and the process tree is then ended, as it is after 20 seconds without an answer. It takes about 0.4 seconds and
  sends no prompt. The pickers name the default model on their **Default model** row ("unless Codex is set to
  another": Codex's `config.toml` can pick another) and the default level on the effort column's **Default**. Tested on a recorded reply (`fixtures/codex/model-list.json`) and against a stand-in
  server, so the tests don't need Codex.

Each harness's answer is current for ten minutes, by the CLI path it came from (a changed path rescans). An older list
is served as it is while the CLI is asked again, [like the other checks](#providers-and-detection); a scan that fails
there leaves the last good list. A failed answer is kept too (`retryFailedMs` in `staleCache.ts`), so a signed-out or
hanging CLI doesn't make every listing wait up to its timeout: until a scan succeeds, a listing gets the last good list,
or else the failure, at once, and the CLI is asked again behind it at most once a minute. A retry that ends a failure
with no good list announces nothing: the next listing picks it up. `?refresh=1`, the **Rescan models** button, waits for
a new scan, joining a retry already running when there is no good list. A CLI that is missing, fails, times out or
prints something unexpected, with no good list to fall back on or on a rescan, gives an empty list and an `error`, shown
under the tiers; the fields still take typed models.

An **effort** (`cliEffort[harness]`, optional and additive on a tier and on a custom model, so older settings parse as
they were) goes with the model: its select shows only once a model is set, and offers that model's scanned levels, else
the CLI's own. Clearing the model clears its effort, and so does choosing a model that doesn't take it; the server also
drops an effort for a harness with no model. The effort goes everywhere the model does:

- a new session (`newSessionArgv`; the dialog prefills it);
- headless runs that resolve to a tier or custom model (`resolveOperationModel` returns it with the model): Sail's
  headless agent, the board reviewer, the issue import and Ask. A T3 model standing in for a CLI model carries none; a
  typed model carries its own.

## Code map

| File                                                                                  | What it does                                                                                                                              |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts/src/providers/agentSessions.ts`                                             | `AgentSessionRef`, snapshot, `AGENT_HARNESSES` and resume commands, `startedSessionLine` / `selfLinkLine`, `TerminalSetting`, REST shapes |
| `apps/server/src/integrations/agents/agentSessions.ts`                                       | The status reader, process probe, poller (and the run-based state of Sail sessions), resume and terminal info                        |
| `apps/server/src/integrations/remoteTerminal.ts`                                      | A session on a machine: its tmux name, login-shell quoting, the runner's MCP on the CLI's command line                           |
| `apps/server/src/fleet/runner/detachedSessions.ts`, `runnerInteractive.ts`      | On the machine: finding tmux and the CLIs, the detached script, starting and reopening a session, launch tokens (`terminalFor`)           |
| `apps/server/src/integrations/cortex.ts`                                              | `inTheCloud`: sessions start and open on the task's machine; what Cortex refuses with `NEEDS_RUNNER` (`CLOUD_STANDS`)                     |
| `apps/server/src/integrations/terminal.ts`                                            | Quoting, Windows Terminal detection, the launch for each terminal and shell, named windows, spawning                                     |
| `packages/contracts/src/providers/sessionLaunch.ts`                                             | `CliModel`, launch options, input and result, `SessionPermissions` and `bypassFlags`, `newSessionArgv`, `sessionLabel`                     |
| `packages/contracts/src/providers/agentModels.ts`, `modelTiers.ts`                              | The scan's shape (`AgentModels`); `CliEffort`, `CLI_EFFORTS` and `cliEffort` on a tier                                                    |
| `apps/server/src/integrations/agents/agentModels.ts`                                         | The model scans, their parsers and the cache                                                                  |
| `apps/server/src/integrations/agents/codexAppServer.ts`                                      | Codex's `model/list` over `codex app-server`                                                           |
| `apps/server/src/integrations/agents/sessionLaunch.ts`                                       | The launch options, starting a session on its machine (`startDetachedOnMachine`), and the refusal for a task no machine holds            |
| `packages/contracts/src/providers/providers.ts`                                                 | `ProviderId`, `PROVIDERS`, the `providers` setting, `ProvidersStatus`, `harnessCliSetting`, `providerActive`                              |
| `apps/server/src/integrations/agents/providers.ts`                                           | `GET /api/providers`: CLI, MCP, T3 and models checks, their cache, and the seed from detection                                   |
| `apps/server/src/integrations/t3/t3AntigravityLinks.ts`                                | Stray files at T3 Code's Antigravity skill links, and their repair                                                               |
| `apps/server/src/db/codeMigrations.ts`                                                | `040_providers_settings`: seeds the list and moves the CLI paths                                           |
| `apps/web/src/components/settings/agents/ProvidersSection.tsx`, `BoardAccess.tsx` | Settings → Providers: the providers, each with its machines and board access |
| `apps/web/src/components/models/`                                                     | The shared model picker of the Models page, the new-session and planning dialogs and every other model control (`*.logic.ts` tested)      |
| `apps/server/src/db/migrations/015_agent_session_links.sql`                           | Adds the `agent_session` link kind                                                                                                        |
| `apps/server/src/http/routes/system.ts`                                               | `/api/links/:id/resume`, `/api/links/:id/resume-command`, `/api/terminal`, `/api/providers`, `/api/agent-models`                          |
| `apps/server/src/http/routes/tasks.ts`                                                | `/api/tasks/:id/session-launch-options`, `/api/tasks/:id/sessions`                                                                        |
| `apps/server/src/commands/actions/links.ts`                                                  | `link` with `agentSession`                                                                                                                |
| `apps/server/src/integrations/agents/claudeTranscript.ts`                                    | Condensing a Claude Code transcript, redaction, paging                                                                           |
| `apps/server/src/integrations/agents/sessionTranscript.ts`                                   | Choosing the linked session and finding its transcript                                                                           |
| `apps/server/src/commands/actions/reviews.ts`                                            | `get_session_transcript`                                                                                                                  |
| `apps/web/src/components/sessions/`                                                   | Status and warning copy, the warning dialog, shared menu items, `useSessionActions`                                                       |
| `apps/web/src/components/handoff/SessionLaunchDialog.tsx`                             | The new-session dialog (`sessionLaunch.logic.ts`)                                                                                         |
| `apps/web/src/components/handoff/SessionPermissionsPicker.tsx`                        | The permissions pill, its remembered pick per CLI and the Bypass-in-checkout warning                                                      |
