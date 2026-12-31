# Suggested changes

Board task: #177.

Agents run with prompts and skills the user chose: the review and planning skills in Settings, the skills chosen in
built-in automations' settings, custom automations' prompts and the skills those name. An agent that sees one of them
mislead agents or waste their time can suggest a rewrite, with its reasons and evidence. The user sees a diff in Settings and accepts or rejects it. Nothing is
written without the user. It is built for the [Dream](#dream) built-in, but any agent can use it.

User-facing: [guide/settings.md](../guide/settings.md#suggested-changes).

## How it works

### What can be changed

`targets()` in `apps/server/src/services/suggestions.ts` builds the list fresh on every call, from what the board
uses right now. Each target has a key agents pass around (`editableTargetKey` in
`packages/contracts/src/suggestions.ts`). A built-in automation's skill is one a `skill` field of its settings chooses
(Start planned's Implement skill, Review PRs' and Fix PRs' skill: `SailService.chosenSkills`); one a project inherits
from the board is listed once, as the board's:

| Target                                                                  | Key               | Accepting writes                                  |
| ----------------------------------------------------------------------- | ----------------- | ------------------------------------------------- |
| A skill the review or planning setting names, on the board or a project | `skill:<name>`    | The board's skill (a built-in one: see below)     |
| A skill a built-in automation's settings choose, on board or project    | `skill:<name>`    | The board's skill                                 |
| A skill a custom automation names                                       | `skill:<name>`    | The board's skill                                 |
| A custom automation's agent prompt                                      | `automation:<id>` | The automation's prompt                           |

The skills are the board's own, as Cortex holds them (`services.skills`, [mcp.md](mcp.md#the-boards-skills)) and
installs them on every machine: a name is looked up there, and a skill only a machine has (one of its own, which the
board doesn't hold) is no target. So a suggestion is the same wherever the agent that made it ran, and accepting it
changes the skill for every machine at its next skill sync.

Orchestrate's extra instructions (#138) don't exist yet, so they aren't a target.

### Suggesting

Agents use three commands, `suggestions list`, `show` and `write` (`apps/server/src/commands/actions/suggestions.ts`). Dream's
runs call them as the MCP tools below, which [a coding agent's list leaves out](mcp.md#tools-off-the-list):

- `list_editable_prompts`: every target with its key, title, where it is used, and whether it is built-in.
- `get_editable_prompt(target)`: the current text and its hash (the first 16 hex digits of its SHA-256), and the
  target's five latest suggestions (`forTarget`) with their status, date and the rationale's first line, so an agent
  can tell what the user accepted or rejected and doesn't propose a rejected change again.
- `suggest_change(target, baseHash, proposed, rationale, evidence[])`: `proposed` is the whole new text. The board
  refuses a key it doesn't list (NOT_FOUND), a hash that isn't the current text's (CONFLICT, with a hint to read it
  again), a text that is the same as the current one, a skill text the board couldn't keep (too long), and an
  automation prompt the automation couldn't save (an unknown `{{placeholder}}`, too long).

A suggestion stores the text the agent read (`base_text`) as well as its hash, so the diff still shows after the
target changes. One suggestion per target is open at a time: a new one marks the open one `superseded`. Each new
suggestion sends a `suggestion` notification (switchable in Settings like the others); clicking it in the inbox
opens the Suggestions section.

### Deciding

Only the user decides, over REST (`apps/server/src/http/routes/suggestions.ts`); there is no MCP tool for it.

| Route                                 | Does                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------- |
| `GET /api/suggestions`                | Open ones (oldest first), then the newest 30 decided, and the open count     |
| `POST /api/suggestions/:id/accept`    | Applies it, or marks it stale; returns the suggestion either way             |
| `POST /api/suggestions/:id/reject`    | Marks it rejected                                                           |

Accepting re-resolves the target and compares the current text's hash with the base hash. A target that is no
longer in use or that the board no longer has, or a text that changed since the agent read it, marks the suggestion
`stale` and writes nothing. Otherwise:

- **A skill of the user's or an automation's** is updated in the board's table (`skills.update`). A text with CRLF
  line endings keeps them. Machines get the new text from the skill sync, which follows `skills.changed`.
- **An automation prompt** is saved through `customAutomations.update`, with the same checks as the editor.
- **A built-in skill** changes with the app only, so the change is kept as the user's own skill, `<name>-custom`
  (then `-custom-2`, `-3`… if taken), and in the same write the review and planning settings (the board's and each
  project's) and the custom automations that named the built-in switch to it. A step that fails leaves no copy behind.

Statuses: `open`, `accepted`, `rejected`, `stale`, `superseded`. A decided suggestion records who decided, when,
and an `outcome` line (what was written, or why it went stale). Every change publishes `suggestions.changed` with the
open count, and the web app refetches the list. So does a change to a skill, a custom automation or which of them is
used, on any board of the server, since an open suggestion may be out of date with it.

### The Settings section

**Settings → Skills → Suggested changes** (`apps/web/src/components/settings/SuggestionsSection.tsx`) lists the open
suggestions, with the open count beside the section in the settings list. Each shows the agent's rationale (Markdown,
without images), the evidence (`#N` opens the task, http(s) URLs open in a new tab, anything else is text), notes on
what accepting does (a built-in skill is saved as the user's own, the board's skill changes for every machine), and a line diff
of the text the agent read against its proposal (`suggestions.logic.ts`), with unchanged stretches folded. **Show the
whole proposed text** shows it all. Accept is disabled when the target has changed or gone. Decided suggestions are
listed below as history.

Suggestions are backed up (`suggestions.json`), so a restore keeps the ones the user hasn't decided. A row whose key
this version can't read (an old board's suggestion to a built-in skill by its retired `builtin:` key) is left out of
every read: nothing could apply it.

### Dream

`improve_automations` (`apps/server/src/sail/automations/improveAutomations.ts`, #133) is the built-in agent
that writes suggestions on a schedule. It was called Improve automations until #524. People read the new name
(`SAIL_IMPROVE_TITLE`, `contracts/improveSkill.ts`), also in place of its runs' actor (`actorTitle`); the key, the
`improve` operation, `sailImprove`, the dedupe keys, the actor and the settings row ids kept the old one, as saved
boards have them. User-facing: [guide/sail.md](../guide/sail.md#dream);
how it runs as an automation: [sail.md](sail.md#automations).

- **Opt-in, per automation.** It reviews only the automations the user switched **Let machines suggest
  improvements** on for, on each one's page (Settings › Automations). The switch is off by default and is there for every
  automation that starts an agent, built-in or custom (`improvable` in `services/sail.ts`; not Dream itself). The
  keys are one board setting, `sailImprove` (`SAIL_IMPROVE_KEY`, backed up with the other exported settings), read
  through `SailService.improveOptIns`; a deleted custom automation drops out. `PUT /api/sail/improve/:automation`
  sets it, and `SailAutomation.improve` says it (null for one it can't learn from).
- **Weekly, per project, per machine.** `check` looks at each project it is on in at the latest `weekday` + `time`
  slot (`latestDue`). A slot before the setting last changed (`settingChangedAt(automation, projectId)`) doesn't
  count, so switching it on never backfills. Then it makes one candidate for each machine whose real runs of an
  opted-in automation in the project worked on it within `lookBackDays` (`SailService.machinesThatRan`: a run sent
  there, replayed from there, or gone there with its task), keyed `improve:<projectId>:<machineId>:<slot stamp>`,
  with that machine in its data. A machine that ran none costs nothing, and one Dream run at a time goes to each.
- **On that machine, and no other.** Cortex sends each run to its candidate's machine (`cloudPlacement`, via
  `improveMachineOf` and `namedWorkMachine`), where it waits, unrecorded, while that machine can't take it; it never
  goes to another. Its prompt names the machine and the opted-in automations it ran there, and its handover is that
  machine's (`lastHandover(…, sentTo)`).
- **It reads that machine's Sail runs and sessions only.** The run's tools are served by Cortex (`mcp/sentRunTools.ts`,
  `improveRunTools`), with the board slice's `machineId` set (`ToolContext.onlyMachine`): `board_logbook` lists only
  the Sail runs that worked on that machine, its PR review rounds and the usage it reported, and none of the inbox's
  stalls, which don't say where they happened (`logbook.between(…, machineId)`). `get_task`, `list_tasks`,
  `board_overview` and `epic_overview` leave other machines' Sail runs out of the Logbook (a `sail_run` entry names
  its run by `runId`) and out of the needs-attention flags, which fall back to the latest flagged run on its own
  machine (`machineScoped` in `mcp/shared.ts`). `get_session_transcript` reads only the task's sessions that ran
  there, refusing the others with NOT_FOUND. That is the whole limit: what isn't a Sail run, its flag, the usage in
  the logbook, a stall or a transcript, it reads as any reader of the board does. Notes and finished tasks in
  `board_logbook`, local review rounds, a task's usage line across every machine in `get_task`, its last note, its
  `request_attention` flags and other machines' session links all still show.
- **The skill is in the prompt.** The built-in skill text (`BUILTIN_IMPROVE_SKILL_BODY`, `contracts/improveSkill.ts`)
  goes into `improvePrompt`, so there is no file to install and no way to run without it. This replaced the shipped
  "Improve prompts and skills" example (#134), which an agent could only follow if the user had imported it with its
  skill, and which otherwise proposed nothing without saying so. A skill chosen in the `skill` field is read from the
  board's skills (`improveSkillText`) and sent instead; when the board holds none of that name, the run fails
  (`status: failed`) with an error naming the skill rather than running without rules.
- **It compares the texts.** Besides what went wrong in the runs, the skill has it look for passages that repeat,
  contradict or are out of date. For that the prompt carries the current text of every target the run may change
  (`improveTexts`, the same rule as `improveTargetAllowed`), quoted as data. Whole texts only, `IMPROVE_TEXTS_MAX`
  characters in all; one that doesn't fit is named, for the agent to read with `get_editable_prompt`. A removal is a
  change like any other, shown as a diff.
- **No evidence, no suggestion.** `suggest` refuses a Dream run's suggestion with empty `evidence` (VALIDATION), so it
  replaces nothing, notifies nobody and the agent can put it right. Other agents may leave it out. What is enough is
  the skill's to say (its section 5): two tasks or runs, one at real cost, or the quoted lines when the text itself
  repeats, contradicts or was replaced. Runs with no task count, as a scheduled automation's often has none.
- **Tools.** Task-less, headless, read-only and `untrustedInput`, like Orchestrate, served only the board tools in
  `IMPROVE_BOARD_TOOLS` as its [run tools](sail.md#run-tools)' board slice: reads, `get_session_transcript`, the
  three suggestion tools and `request_attention`. No other tool is served, so a tool the board adds is out until it is
  placed (`mcp.test.ts`), and it runs on any provider with run tools, Codex included. It has no `add_to_backlog`:
  it reads transcripts and notes that agents and people wrote, and a task it created could be flagged for Sail.
- **The limits.** The agent is told `maxSuggestions` and `targets`, but a tool can't count or filter, so after the run
  (and also when it fails or times out) `SuggestionsService.limitRun` holds it to them, on Cortex,
  once the machine's job has ended. The run's board slice pins its actor (`runTools.board.actor`: every write is
  recorded under it, whatever `actor` the agent passes) as
  `improve-automations:<first 8 of the run id>`, and only the open suggestions under that actor are looked at, so
  another machine's or project's run, a custom automation or the user's own session is never touched. It rejects,
  oldest first, those for a kind of target the `targets` setting doesn't allow, those for the prompt of an automation
  that isn't one of the opted-in ones this machine ran (`improveTargetAllowed`; built-in automations have no editable
  prompt, so their runs lead to skill suggestions), those for a skill those automations don't run with
  (`improveSkills`: a custom agent automation's skill, and the skill chosen in a built-in's settings, such as Start
  planned's Implement skill, read through the same `SailService.chosenSkills` that puts it among the targets; a
  built-in's own built-in skill isn't one, as accepting a change to it switches the board's review and planning
  settings instead), and those past the first `max`, each with an `outcome` saying why
  (not a verdict of the user's). A rejected suggestion that had replaced the target's open one (`suggest` supersedes
  it) gives that one back, if nothing else is open for the target. Its `suggestion` notification has already been
  sent. The run's summary says how many it kept and dropped.
- **The owner decides.** Nothing a run suggests is applied until the user accepts it under Settings › Skills › Suggested changes.
- **The `improve` operation** (Deep tier by default) is the model's setting; `modelChoice` and
  `timeoutMinutes` are its runner options.

## Decisions

- **The agent's text is untrusted.** Nothing is applied without the user's click, the whole change is shown first,
  the rationale renders without images (so it can't make the browser fetch a URL), and only `http(s)` evidence
  becomes a link.
- **Only listed targets.** A key names a target, never a free path: `skill:<name>` is accepted only while a setting
  or a custom automation names that skill and the board holds it, so a suggestion can't aim a write at a file or at a
  skill nothing uses.
- **The board's skills, not files.** Cortex holds the skills and installs them on every machine, so a change is
  accepted once, there, and reaches every machine; a file on one machine would be overwritten by the next skill sync.
- **Stale, not merged.** If the text changed after the agent read it, the suggestion goes stale instead of being
  merged in: a merge the user didn't see is exactly what a suggestion is meant to avoid. The agent can suggest again
  on the new text.
- **Whole text, not a patch.** Agents send the whole new text and the board diffs it. Agents write whole texts
  reliably; patches that don't apply would be a new way to fail.
- **Superseded keeps history.** A newer suggestion for the same target replaces the open one but leaves it in the
  history, so the user can see the agent changed its mind.

## Alternatives considered

| Option                                              | Why not chosen                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Let agents edit skill files directly                | Changes nobody reviewed, to text that steers every later agent                                 |
| An MCP tool to accept                               | Deciding is the user's; an agent accepting its own suggestion defeats the point                |
| Edit the built-in skills in place (a stored override) | The built-ins ship with the board and change with it; a separate skill of the user's is theirs, and every machine gets it |
| One Dream run per project over every machine's runs | Each machine's owner shares its own sessions (Share session history); a run per machine reads only what that machine did |
| Review every automation's runs                       | Each review costs the user a decision; they choose which automations are worth it            |

## Code map

| File                                                     | What it does                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| `packages/contracts/src/suggestions.ts`                  | `EditableTarget` and its keys, `Suggestion`, `SuggestionView`, `SuggestChangeInput` |
| `apps/server/src/db/migrations/030_suggestions.sql`      | The `suggestions` table; a partial unique index keeps one open per target |
| `apps/server/src/db/repos/suggestions.ts`                | Typed SQL                                                                 |
| `apps/server/src/services/suggestions.ts`                | Targets, hashing, suggest, accept (with the built-in fork), reject       |
| `apps/server/src/sail/automations/improveAutomations.ts` | The built-in weekly agent that writes suggestions |
| `packages/contracts/src/improveSkill.ts`                 | Its skill text                                                            |
| `apps/server/src/commands/actions/suggestions.ts`            | `list_editable_prompts`, `get_editable_prompt`, `suggest_change`          |
| `apps/server/src/http/routes/suggestions.ts`             | List, accept, reject                                                      |
| `apps/web/src/components/settings/SuggestionsSection.tsx` | The Settings section                                                     |
| `apps/web/src/components/settings/suggestions.logic.ts`  | Line diff, folding, evidence parsing                                      |
| `apps/web/src/state/suggestions.ts`                      | Query and mutations                                                       |
