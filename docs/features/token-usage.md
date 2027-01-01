# Token usage

The tokens agents used on a task, and what they would have cost at API list prices. A task's panel shows its
sessions, threads and board runs in a Usage section; the stats page adds them up by week, model, harness, automation
and task; `get_task` prints one line of it for agents.

## How it works

### Sources

Usage is read only for sessions and threads linked to a task, and for the board's own headless runs. Nothing else on
disk is read. Each stored row says where it came from (`source`):

| Source       | What                                                                                                                                                                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transcript` | Claude Code: `<claudeDir>/projects/<folder>/<id>.jsonl` and `<id>/subagents/*.jsonl` (subagents count toward the session). Codex: `rollout-*-<id>.jsonl` in `$CODEX_HOME/sessions/YYYY/MM/DD/` or, once archived, `archived_sessions/`.                                                                            |
| `t3_turn`    | A T3 Code thread's per-turn usage (`GET /api/orchestration/threads/:id`), for each provider thread behind it that has no transcript here: a remote T3, a cleaned-up file, or a driver the board has no reader for (OpenCode, ACP agents).                                                                                |
| `run_output` | A headless run's own JSON output, for runs that keep no transcript: the board reviewer, issue import, settings questions and Sail runs with no session file. Claude Code reports `modelUsage` and `total_cost_usd`; Codex reports usage on `turn.completed` and no cost; Antigravity (over ACP) reports each turn's usage in `session/prompt`'s result and no cost. |

A session is counted from one source only. A transcript wins: reading one drops any run rows stored for the same
session, and a run whose session has a transcript is read from the transcript instead of its output.

A T3 thread resolves to the provider sessions behind it (`providerThreads[].nativeThreadRef`; a hand-off or fork adds
more). Each is stored under `(harness, nativeId)`, the same key a self-linked agent session uses, so a thread whose agent
also linked its own session is counted once, and shown once, as the thread (Attribution). The thread's sessions are
recorded in `session_usage_thread`. A
provider session whose transcript was read once stays on those rows after the file is cleaned up, instead of falling
back to T3's turns and counting them twice.

### Copilot CLI

Not read yet: the CLI isn't installed on the machine this was built on, so the shape of its session files couldn't be
checked. A Copilot session shows "not tracked" in the panel and adds nothing. Its headless output returns no usage.

### Antigravity

The board's own Antigravity runs are counted from ACP: each `session/prompt` result carries the turn's documented
`usage`, and the ACP driver (`acp/driver.ts`) adds up every turn of the run, the result reminder's too, and stores the
sum as `run_output` under the run's model, else the model `session/new` reports the session started on
(`models.currentModelId`). On agy 1.5.24 (fixtures `antigravity/acp-usage-*.jsonl`) a turn's
`totalTokens = inputTokens + cachedReadTokens + outputTokens`: `inputTokens` leaves out the cached reads,
`outputTokens` takes in the thinking (`thoughtTokens` is a part of it, not added again), and `cachedWriteTokens` was 0
on Gemini and Claude alike; any it reports count as 5-minute writes. agy names a model with its thinking level
(`gemini-4-neon-high`), which prices at its base model's entry. Runs carry no cost of their own, so theirs is estimated.
A run that ends by timing out or being stopped has no outcome to carry the sum, so its tokens aren't counted: Claude
Code's and Codex's are found again in their transcripts, but ACP's usage is Antigravity's only record. An edit run
links its conversation to the task ([ACP edits](sail.md#acp-edits)), and its usage is stored under that session id,
so the linked session shows the run's tokens rather than "not tracked"; an edit's re-prompts after a refusal count too.

An Antigravity session linked by hand (the interactive CLI) is still not read: its only record is agy's undocumented
protobuf files, so the board has no reader for it (`readerFor` returns null) and the session shows "not tracked". Any
harness without a reader is shown that way. A T3 Code thread on T3's `antigravity` driver is counted from T3's own
turns (`t3_turn`), as for any driver without a reader.

### Parsing

- Claude Code writes a line per content block and repeats the message's usage on each: a message is counted once per
  `message.id` + `requestId`, from the largest copy (a later copy can carry more output). `<synthetic>` messages and
  lines of another session id (history a fork copied) are skipped. Cache writes split into 5-minute and 1-hour from
  `usage.cache_creation`.
- Codex: `token_usage_record` lines, deduped by `response_id`; older rollouts without them are counted as the growth of
  `total_token_usage` between `token_count` events (a repeat adds nothing, a drop is a fresh start). `input_tokens`
  includes cached input. The model is the latest `turn_context`'s.
- T3: `inputTokens` includes cache reads and writes (they are taken out); reasoning is part of output; a turn marked
  `unavailable` counts nothing. The model is the turn's `models[0]`, else its run's `modelSelection.model`.
- An unexpected line is skipped, never guessed at. Only complete lines are read.

### Storage and reading

`session_usage` keeps token sums per `(harness, session_id, source_file, local day, model)`; `session_usage_cursor`
keeps how far each file was read, with a hash of the bytes before the cursor and the reader's own state. A read starts
at the cursor; a file that shrank or whose earlier bytes changed is read again from the start and its rows replaced,
without touching the session's other files. `source_file` is relative to the session (a Codex rollout's file name), so
archiving a rollout doesn't read it as new.

Files are read when a session or thread is linked, on the session poll for running sessions, on the T3 poll for working
threads (at most once a minute) and once when a thread settles, when a headless run ends, and on a 10-minute sweep of
every linked session and T3 thread (archived tasks included), which also runs 30 seconds after start. The sweep
re-reads every thread, since the T3 poll runs only while a browser is connected: turns taken with no board open, or
across a restart, are counted there. It skips files whose size hasn't changed. A task's card is refreshed at most once a minute because of usage.

### The sweep

A board with months of sessions links gigabytes of transcripts, and everything here runs on the server's one thread,
so nothing in a read may hold it for long (a 12 ms task fetch once took a second behind a sweep, #48):

- **Reads are async and sliced.** `readUsageFile` reads with `fs/promises` a megabyte at a time (up to 32 MiB a read;
  the rest waits for the next), parses that slice's complete lines and gives the event loop a turn before the next.
  The sweep gives it a turn after each session and thread too.
- **Where a session's files are is remembered** (`integrations/usage/usageLocator.ts`). Finding one can mean looking in every
  Claude project folder (a cwd that doesn't match the folder) or walking the whole Codex session tree; the place found
  is checked with one stat next time, and searched for again only when the file is gone (Codex archived it, it moved).
  A session found nowhere (cleaned up, or run on another machine) isn't searched for again for an hour. The cheap look
  still runs every time, the session's own cwd folder or today's and yesterday's Codex folders, so a session that has
  just written its first line is found at once; a link made just now and a run that just ended (`fresh`) search
  everywhere regardless. Two kinds of read search again sooner than the hour (`eager`), each time once as long has passed
  as the session was already missing for: a session behind a T3 thread until its transcript has been read once, as T3
  doesn't say which folder it ran in and the cheap look can't find it, and the sessions Cortex asks a machine about, which
  include those cleaned up long ago.
- **Reads of one session wait for each other.** A read takes the stored cursor before it awaits the file, so two at once
  (the sweep and the session poll, say) would both start from it and count the same lines twice. `scanSession` runs
  behind a promise chain per `harness:sessionId`, `scanThread` behind one per thread.
- **A runner's boards sweep one after another** and share what is remembered of the files
  ([One machine, many boards](fleet.md#one-machine-many-boards)).
- **Stopping the service ends a sweep in flight** at its next session, since the database closes behind it on shutdown.

`usage.bench.test.ts` measures the longest block during a sweep of about 200 sessions (a 31 MB transcript, missing
files, a two-year Codex tree): `USAGE_BENCH=1 pnpm --filter @repo/server exec vitest run src/services/usage.bench.test.ts
--disableConsoleIntercept`. The synchronous sweep blocked for its whole length (about 330 ms there, over a second on a
busy machine); now the longest block is under 10 ms.

### Cost

Worked out when read, never stored: tokens × a price per million tokens, keyed by model name only (so Copilot or T3
running a known model is priced the same way). Prices come from, in order:

1. LiteLLM's price list, fetched once a day (below).
2. The built-in table in `packages/contracts/src/providers/modelPricing.ts` (`MODEL_PRICES`), the offline fallback: the
   standard-tier list prices from Anthropic's, OpenAI's and Google's pricing pages on `MODEL_PRICES_AS_OF`. Update the
   entries and that date together.

Between the fetched list and the built-in table the longer matching name wins, the fetched one on a tie, so a `-pro`
model the fetched list lacks keeps its own built-in price instead of taking its base model's.

A name matches the longest key it starts with after lowercasing and dropping a bracketed suffix (`[1m]`) or a provider
prefix; a date or a word may follow (`-20251001`, `-codex`) but not another version number, so an unknown newer model
stays unpriced instead of taking an older one's price; a `-pro` model has its own key. Keys are normalised once per
table, not on every lookup. Claude's 1-hour cache writes are priced at 2× input, 5-minute ones at 1.25×. OpenAI's GPT-6
and GPT-5.6 models charge 1.25× input for a 30-minute cache write, which is the rate Codex's single cache-write count
gets; older OpenAI models and Gemini bill writes as plain input.

Long-context rates (Haiku 5.5 past 100K-token prompts, OpenAI past 272K, Gemini 3.1 Pro past 200K) aren't modelled,
since a transcript doesn't give a request's prompt size, so very long prompts are underestimated. Models no source
lists (Codex's `codex-auto-review`) stay unpriced.

Past usage is repriced at the current prices whenever it's read: a price change or a new fetch applies to
old rows too. A model with no price shows its tokens and "no price", never $0. The UI marks estimates with `~` and
calls them API-equivalent: a subscription may cost less. A cost a run reported itself is shown as reported, without
the `~`. The panel's footnote and the stats page's info button say where the prices came from (`TaskUsage.prices`,
`StatsResponse.prices`: source, date and status).

#### LiteLLM's price list

`integrations/usage/modelPrices.ts` fetches `model_prices_and_context_window.json` from BerriAI/litellm on
raw.githubusercontent.com, falling back to the same file through `api.github.com` (`Accept:
application/vnd.github.raw+json`), with a 10-second timeout. It checks hourly whether the list is a day old and
fetches then, only on Cortex, which works out every cost, and only while the pollers run; a failed fetch waits at least a minute before the next.
Calls in flight are shared. There is nothing to set: no route, no setting and no price of the user's own.

- **What is read.** Only entries whose `litellm_provider` is `anthropic`, `openai` or `gemini`: their own list prices,
  the ones the built-in table uses. Azure, Bedrock and reseller entries list the same models at other prices and are
  ignored. LiteLLM gives USD per token, multiplied by 1e6.
- **Mapping.** `input` and `output` from `input_cost_per_token` and `output_cost_per_token`; an entry missing either is
  dropped, so cost is never understated. `cacheRead` from `cache_read_input_token_cost`, `cacheWrite5m` from
  `cache_creation_input_token_cost`, each else the input rate. `cacheWrite1h` from
  `cache_creation_input_token_cost_above_1hr` (Claude), else `…_above_12hr` (OpenAI), else `cacheWrite5m`.
- **Conflicts.** Two first-party entries that normalise to the same name at different prices drop it, and the built-in
  table prices it.
- **Cache.** The last good raw document and its fetch time are kept at `<data dir>/model-prices.json`, written
  atomically and re-parsed on start, so a restart or being offline still has prices and a parser fix applies without
  a fetch. A response with no usable entries never replaces it. It isn't backed up: it can be fetched again.
- **Status.** `fresh`: fetched by this server run. `cached`: read from disk, or the last fetch failed and the copy is
  still used. `unavailable`: nothing was ever fetched, so the built-in table prices.
- **Tests and the sandbox.** The fetcher and clock are injected; only `integrations/index.ts` passes the real `fetch`,
  and the test harness passes one that always fails. The sandbox seeds a small list with the current time
  (`seedModelPrices`), and its pollers are off, so it never fetches.

### Attribution

A task's panel shows every session and thread it links in full, marked "shared with #x" when another task links it
too (directly, or a session behind the thread), plus its board runs. Rows follow link order, then board runs.

An agent running in T3 Code links its thread and also its own Claude Code session (`selfLinkHosts`), and both resolve
to the same stored rows. The panel picks the thread: a session behind a T3 thread the task links is folded into that
thread's row (T3 icon, harness `t3`), wherever its own link sits in the order; only a session no linked thread covers
gets a row of its own. The session link stays (Open in terminal, resume, live status); only the usage row moves. The
thread row is named by the label the agent gave its session ("Planning #169") when exactly one session behind it has
one, with the thread's own title kept in `threadTitle` and shown as "Thread: …" when the row is expanded; otherwise by
the thread's title. Expanded, a thread row's model lines name the provider behind it ("Claude Code · claude-opus-5-5"),
one line per provider and model, so a thread that switched providers shows each; tokens counted from T3's own turns
(`t3_turn`) have no provider to name. A session behind two linked threads goes to the first. Until the thread has been read
(`session_usage_thread` is empty while T3 Code isn't running), the session shows as its own Claude Code row and moves
under the thread once the read lands.

Stats count each session once, under the task that linked it first (directly or through a thread), like
`agent_sessions_started`. Its harness bucket is "T3 threads" when any live task links a thread it ran behind, whichever
link came first, so Stats and the panel agree; past weeks re-bucket on read. A run counts under the task it was for, and a task-less run only on the whole
board. A session a Sail run kept (`sail_runs.session_id`) also counts under that run's automation. "Sail
overhead" counts only automations; the board's own runs (`review`, `import`, `ask`) show beside them in the cost by
run, never in Sail's figure. An import that fails after spending tokens records nothing: its output is lost
with the error. The stats' model comparison takes the same attribution and splits a task's rows further, by the
phase of its life each went to (planning, build, review, fixes), from the run that made it or the task's status when
its session was linked ([stats.md](stats.md#phases)); `attributed` names the link each row counts through (`linkId`)
for that. Unlinking keeps the rows; purging a task deletes its run rows and
the rows of its own sessions and threads no other task links, never those of a session unlinked earlier or a
task-less run's.

### On a connected machine

Cortex reads no files of its own: its harness homes are an empty folder in its data dir (`cloudHomes` in `config.ts`),
so the readers above find nothing there, and it reads no T3 thread's turns (`t3ThreadUsage` answers nothing in
`integrations/cortex.ts`). The sessions and runs of a task that runs on a machine leave their files on that machine,
whose runner reads them into its own `session_usage`. Two paths bring those rows to Cortex
([ADR 0047](../decisions/0047-machines-are-the-source-of-truth-for-their-activity.md)):

- **Sail runs and reviews** bring their usage back with the job's result: each model's tokens
  (`MachineRunUsage.usage`, `RunnerResult.usage`) beside the reported cost. Cortex stores them as the run's
  `run_output` rows with `recordRun` (`keepUsage` in `fleet/cortex/remoteWork.ts`; reviews in `reviewFallbacks.ts`), so the
  figures show as soon as the run ends. A run's result marks it `fromMachine`: no files on Cortex are looked for, and
  nothing is stored when that machine's activity report has brought the session already
  (`sessionUsage.reportedByMachine`), as it can when the result lands late (a re-attach after a restart).
- **Activity reports** (`activity.read`, [stats.md](stats.md#commits) has the schedule) list the sessions and T3
  threads the machine's own links name (a link whose `ref.machine` is that machine) for each project. The machine reads
  them with the readers above and sends back the whole rows of each one that changed since the last report, never a
  delta. `replaceFromMachine` (`db/repos/sessionUsage.ts`) writes them over what that machine sent before for the
  session, and over the board's own run rows for it, so a Sail run's `run_output` gives way to its transcript as the
  transcript wins at home. A thread's sessions come with it and fill `session_usage_thread`.

Rows a machine sent are kept with `machine_id`, the board's machine they came from; `TaskUsageRow.machine` is its
name, which the panel shows as "on devbox", and they are priced on the board like its own.

## Decisions

- **History is kept.** Claude Code deletes transcripts after 30 days, so the rows outlive their files. That is a
  departure from the stats' "nothing recorded for the purpose", and why backups include `session_usage` with its
  cursors and thread map: restoring rows without cursors would read the files again and count them twice.
- **The transcript always wins over a run's reported cost.** The plan once kept a run's reported cost unless the
  transcript showed later use; reading the transcript is simpler and is never too low when a user carries on a
  Sail session by hand.
- **Prices are fetched from LiteLLM.** #152 shipped with a hand-kept table and no network access; it went stale within
  a month (missing models, a cache-read rate twice the real one) and providers announce price changes ahead. #155
  reversed that on purpose: LiteLLM's list is fetched daily, as T3 Code does, with the built-in table kept as the
  offline fallback. Only first-party entries are read, unlike T3 Code's merging of
  every provider's aliases, which would drop models a reseller lists without a cache rate.
- **No prices of the user's own.** There was a setting to override a price and one to turn the fetch off. Both were
  removed: prices keep themselves up to date, and the built-in table covers being offline.

## Code map

| What                                         | Where                                                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Types, price table, estimate, LiteLLM parser | `packages/contracts/src/usage.ts`, `modelPricing.ts`                                     |
| Fetching LiteLLM's list, its cache, status   | `apps/server/src/integrations/usage/modelPrices.ts`                                              |
| Tables                                       | `apps/server/src/db/migrations/050_session_usage.sql`, `db/repos/sessionUsage.ts`        |
| Incremental file reading                     | `apps/server/src/integrations/usage/usageFiles.ts`                                             |
| Finding a session's files, the path cache    | `apps/server/src/integrations/usage/usageLocator.ts`                                           |
| Readers                                      | `integrations/usage/claudeUsage.ts`, `codexUsage.ts`, `t3Usage.ts`, `runUsage.ts` (`acpTurnUsage`, summed in `acp/driver.ts`) |
| Scanning, run records, a task's usage        | `apps/server/src/services/usage.ts`                                                      |
| Triggers                                     | `integrations/usage/usageSweep.ts`, `agentSessions.ts` (poll), `t3.ts` (applyShell), `index.ts` (refreshLink) |
| A machine's rows on Cortex                   | `fleet/runner/activityOperation.ts`, `activityReports.ts`, `services/activity.ts`; runs in `fleet/cortex/remoteWork.ts` (`keepUsage`) |
| Attribution and cost for stats and Spend     | `services/usage.ts` (`attributed`)                                                       |
| Stats series and breakdowns                  | `apps/server/src/services/stats.ts`; `board_logbook`'s Spend in `services/logbook.ts`  |
| Phases and the model comparison              | `apps/server/src/services/modelComparison.ts`                                            |
| `get_task` line                              | `apps/server/src/mcp/format.ts` (`usageLine`)                                            |
| Panel section                                | `apps/web/src/components/task/UsageSection.tsx`, `usage.logic.ts`                        |
| Stats section                                | `apps/web/src/components/stats/StatsPage.tsx` (Tokens & cost)                            |
| Sandbox data                                 | `apps/server/src/dev/usageSeed.ts` (stats scenario; `seedModelPrices` for every seed)    |
