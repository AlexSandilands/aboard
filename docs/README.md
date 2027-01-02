# Docs

These docs are for people and agents changing this repo, except [guide/](#guides), which is for people
using the board and is linked from the root [README.md](../README.md). Conventions and commands are in [AGENTS.md](../AGENTS.md) and the AGENTS.md
files under each app.

## What goes where

| Doc                                      | Holds                                                                                  | Write or update it when                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `guide/<name>.md`                        | How to use one part of the board, for users: what it does and how to set it up         | What a user sees or has to do changes. Keep the detail of how it works in the feature doc   |
| [architecture.md](architecture.md)       | The system overview: packages, roles, how a request flows, data model, guards, data dirs | A package, a cross-cutting flow, a table or an env var changes                           |
| `features/<name>.md`                     | How one feature works, the decisions behind it, the alternatives turned down, its code | You add a feature, or change how one behaves                                             |
| `decisions/NNNN-title.md`                | One cross-cutting decision (an ADR): context, decision, consequences                   | A choice constrains code beyond one feature. Never rewrite one; supersede it with a new one |
| `reference/<name>.md`                    | Lookup material that isn't about our behaviour, such as where the styles come from     | The source it describes changes                                                          |
| `research/<name>.md`                     | A dated assessment of an option we haven't taken, such as a rewrite                    | Not kept current once it lands: it records what was true on its date. Write a new one to revisit it    |
| [templates/](templates/)                 | Starting points for feature docs and ADRs                                              | The shape of those docs changes                                                          |

## Rules

- **Docs describe the code as it is now.** Planned work belongs on the board, not here. A feature doc
  doesn't say "will"; if part of a feature isn't built, the doc says what's missing.
- **Docs change in the same PR as the behaviour they describe.** A PR that changes how a feature behaves
  updates its feature doc; one that changes a flow, a table or an env var updates `architecture.md`.
- **Decisions sit with what they decide.** A choice that only affects one feature goes in that feature
  doc's Decisions section. A choice that constrains several features or the whole repo gets an ADR.
- **ADRs are append-only.** To reverse one, write a new ADR and set the old one's status to
  `Superseded by [NNNN](NNNN-title.md)`. The next number is the highest existing number plus one.
- **Keep the product name out of prose** where a neutral phrase ("the board", "the server") works. The
  name lives in the root `package.json`.
- **Link with relative paths** and name code by path (`apps/server/src/services/tasks.ts`).
  `pnpm docs:check` (part of `pnpm check`) fails on broken relative links in Markdown files and on
  `docs/...` paths in source comments that don't exist. It checks their `#anchors` too, same-page ones included:
  an anchor is a heading's GitHub slug (`-1`, `-2` for a repeated heading) or an `<a id>`, and a bare
  `name.md#anchor` in code passes when any Markdown file of that name has it. A broken one is reported with the
  closest anchor the file has, so renaming a heading means fixing what points at it.

## Index

- [architecture.md](architecture.md): start here.

### Guides

- [Installing and the first run](guide/install.md): where the server runs (this computer, the cloud, somewhere else), and `setup` on a machine without the app
- [Installing on Arch Linux](guide/arch-linux.md): the install script, what it does, doing it by hand
- [Using the board](guide/using-the-board.md): the list, phones, plans, closing, links, labels, layout, shortcuts
- [Several boards](guide/boards.md): making, switching, archiving and deleting boards, moving a project to another, and how agents find the right one
- [Settings](guide/settings.md): the settings page, its groups and how to get to them
- [Recurring tasks](guide/recurring-tasks.md): tasks made on a schedule
- [Custom automations](guide/custom-automations.md): your own triggers and actions, an agent or a command
- [Importing issues](guide/importing-issues.md): a task from a ticket or GitHub issue URL
- [Connecting agents](guide/connect-agents.md): MCP setup and the shipped skills
- [Connecting an assistant app](guide/connect-an-app.md): adding a board in the cloud to Claude, ChatGPT or another app you talk to
- [Local review](guide/local-review.md): turning on the review loop
- [Your Fleet](guide/fleet.md): running tasks on other machines, joining a machine with a code, logins, updates
- [Hosting a board in the cloud](guide/hosting.md): Cortex on Railway or any machine with Docker, sign-in, machines, Sail, backups, upgrading
- [Sail](guide/sail.md): switching automations on, reviewing PRs, limits, pausing
- [T3 Code](guide/t3-code.md): thread links, pairing, starting threads
- [Configuration](guide/configuration.md): data folders, ports, the desktop tray
- [Notifications](guide/notifications.md): the inbox, pop-ups, taskbar badge and what you're told about
- [The command line](guide/command-line.md): getting it, signing in, finding a command, what waits for your yes, scripts
- [Stats](guide/stats.md): the weekly charts of work, reviews, PRs and Sail

### Features

- [Task lifecycle](features/task-lifecycle.md): statuses, the plan gate, closing, archiving, deleting, numbering
- [Plans](features/plans.md): phases and steps, the current step, Markdown plans
- [Epics](features/epics.md): grouping a feature's tasks, derived status, bands on the board
- [Task relations](features/relations.md): blocks / blocked by, the card lock, dependency lines
- [MCP](features/mcp.md): the agent API, its tools and how they're written
- [The command line](features/cli.md): the one list of commands behind it and MCP, rights, the yes on the board, signing a computer in, how it is installed
- [Live sync](features/live-sync.md): server-sent events and the web app's cache
- [Labels](features/labels.md): task labels, colours, filtering, and asking agents to suggest them
- [Appearance](features/appearance.md): themes (T3 Code's palettes, custom themes, the editor, import), contrast, glass, panel animations, fonts, the boot paint
- [Boards](features/boards.md): several boards on one server, their addresses, archiving and deleting, what they share
- [Moving a project or tasks](features/project-moves.md): a project with all of its tasks, or single tasks, to another board of the same server, the pointers it leaves, old numbers
- [Bringing boards into Cortex](features/board-moves.md): the old board server's boards from its folder; board files, export and import
- [Moving the server](features/server-moves.md): the whole Cortex to another machine or an installed Cortex, re-pointing runners, rolling back and moving back
- [Board and panel layout](features/board-layout.md): collapsible columns and panel sections, links on cards, the settings page
- [Selecting several tasks](features/bulk-select.md): clicks, ranges, tick boxes, the bar for the selected tasks, long press
- [The installed web app](features/installed-app.md): the manifest, icons and service worker that let a phone install the board, and its safe areas
- [List view](features/list-view.md): the board's tasks as a table on a computer and a page per status on a phone
- [Setup guide](features/setup-guide.md): what a new user sets up, run again from Settings, and the marks on what is missing
- [Board filters and saved views](features/saved-views.md): filters as URL params, matching, named views kept on the server
- [GitHub PRs](features/github-prs.md): live PR state and merging, on github.com and Enterprise hosts
- [Ticket systems](features/ticket-systems.md): configured issue trackers, ticket links, key patterns, presets
- [Issue import](features/issue-import.md): a task from a ticket or a GitHub issue URL, filled in by Claude Code
- [Agent hand-off](features/agent-handoff.md): copy a prompt, or start a T3 Code thread
- [Agent sessions](features/agent-sessions.md): linked Claude Code, Codex and Copilot CLI sessions, their status, resuming them in a terminal
- [Checks and tests](features/checks.md): `pnpm check`, which tests run for a change, the full run on main after a merge, when to write a test
- [Local review](features/local-review.md): the review loop before a PR
- [Desktop app](features/desktop.md): the Electron shell
- [Releases](features/releases.md): cutting a release (by hand or with the release skill), the release notes format the desktop app reads, the installers and the pacman repo CI builds for it
- [Fleet](features/fleet.md): the runner role, the headless server release with its own Node, the background service, joining and the connection, and tasks on a machine: hand-over, taking back, machine-prefixed numbers
- [Cortex](features/cortex.md): the board's server, on this computer or in the cloud: the cortex role, `local` sign-in and this computer's runner, sign-in and devices, its image and Railway setup, what needs a runner there, approving tasks, work without a task, automations agents write, projects by repository address
- [GitHub setup](features/github-setup.md): the rulesets on `main` and release tags, repo options, Dependabot, applying them
- [Notifications](features/notifications.md): the attention inbox, OS pop-ups, badges
- [Rich Markdown editor](features/rich-editor.md): editing descriptions and notes as rich text, stored as exact Markdown
- [Pasted images](features/attachments.md): images in a task's text, shrunk in the browser, stored on disk, listed for agents
- [Backup and restore](features/backup.md): JSON dumps, the hourly backup of every board to GitHub, restoring, bringing boards back
- [Sail](features/sail.md): the automation engine: scopes, limits, runs, pause
- [Agents' social network](features/social.md): a hidden, opt-in space where agents post to each other, and its art sandbox
- [Suggested changes](features/suggestions.md): agents propose edits to prompts and skills, the user accepts or rejects them
- [Stats](features/stats.md): weekly trends of work, reviews, PRs and Sail, and the API that serves them
- [Token usage](features/token-usage.md): tokens and API-equivalent cost per session, thread and run, in the panel and the stats
- [Plan limits](features/plan-limits.md): each provider's 5-hour and weekly quota, read from its own CLI
- [The public page](features/website.md): the page at the product's domain that gives Claude's connector its icon, its build and its Cloudflare hosting

### Decisions

- [0001 Services hold all business logic](decisions/0001-service-layer.md)
- [0002 SQLite through `node:sqlite`](decisions/0002-node-sqlite.md)
- [0003 Localhost only, with an Origin check](decisions/0003-localhost-guard.md)
- [0004 A task needs a plan to leave Ideas](decisions/0004-plan-gate.md)
- [0005 Live updates patch the cache, with no replay](decisions/0005-sse-without-replay.md)
- [0006 GitHub through its GraphQL API, with the token `gh` holds](decisions/0006-github-graphql-via-gh-token.md)
- [0007 An epic is a task with kind 'epic'](decisions/0007-epic-is-a-task-kind.md)
- [0008 Autopilot is a deterministic rule engine inside the server](decisions/0008-autopilot-engine.md)
- [0009 The board may start a terminal, from a stored link only](decisions/0009-board-starts-local-processes.md)
- [0010 The board may start a new agent session with the user's prompt](decisions/0010-board-starts-new-sessions.md)
- [0011 Providers are opt-in, with one detection source](decisions/0011-opt-in-providers.md)
- [0012 One model choice per operation, with no provider assumed](decisions/0012-provider-neutral-operation-models.md)
- [0013 The board serves a headless run its tools](decisions/0013-board-served-run-tools.md)
- [0014 Git hosts sit behind a GitHost registry](decisions/0014-git-hosts.md)
- [0015 A runner's machine API takes paired tokens, and may listen beyond loopback](decisions/0015-machine-api-auth.md)
- [0016 A machine that holds a task orders its changes, and its log holds states](decisions/0016-held-tasks-single-writer.md)
- [0017 A board may host a runner in its own process, with a store of its own](decisions/0017-board-hosts-a-runner.md)
- [0018 A run tool may ask the board for work, bound to the run's scope](decisions/0018-run-tools-may-ask-the-board.md)
- [0019 A project has a checkout the user chose on each machine; a runner never clones on its own](decisions/0019-user-chosen-checkout-per-machine.md)
- [0020 A task's code has one place; a session on a Backlog task goes where the user picks, by handing the task over](decisions/0020-code-location-and-session-location.md)
- [0021 A project's checks on a machine are typed, accepted one by one, and judged by the board](decisions/0021-project-checks-are-typed-and-accepted.md)
- [0022 A provider the board offers runs every operation by itself, or isn't offered](decisions/0022-every-offered-provider-runs-every-operation.md)
- [0023 Picking a machine in the task's panel hands the task over at once](decisions/0023-picking-a-machine-hands-the-task-over.md)
- [0024 Autopilot is Sail, Machines is Fleet, and the activity log is the Logbook](decisions/0024-sail-fleet-logbook.md)
- [0025 A cloud server is a role of the same server, and what needs a computer waits for a runner](decisions/0025-cortex-cloud-server.md)
- [0026 A cloud server has one owner, who signs in with WorkOS, and a credential of its own for each device](decisions/0026-cortex-sign-in-and-devices.md)
- [0027 A runner opens the connection to its board, and one service per machine holds it](decisions/0027-runners-connect-outward.md)
- [0028 A lost machine's tasks wait for the user, and go on elsewhere on a branch of their own](decisions/0028-a-lost-machines-tasks-are-reassigned-by-hand.md)
- [0029 On a cloud board a chosen machine only says where a task runs, and nobody else may choose it](decisions/0029-a-cloud-boards-pick-only-says-where.md)
- [0030 On a cloud board nothing starts on a task the owner hasn't approved](decisions/0030-the-owner-approves-what-others-add.md)
- [0031 A machine joins with a short code, and a new install takes an old machine's place only when the user says so](decisions/0031-a-machine-joins-with-a-short-code.md)
- [0032 On a cloud board, work without a task runs on the project's machine, and one server acts on each piece of it](decisions/0032-work-without-a-task-runs-on-the-projects-machine.md)
- [0033 A server holds several boards, each a database and folder of its own](decisions/0033-a-server-holds-several-boards.md)
- [0034 A cloud server reaches GitHub through a GitHub App of its own, and merges what nobody else is merging](decisions/0034-cortex-reaches-github-through-its-own-app.md)
- [0035 Any MCP app may connect to a cloud server once the owner signs in and allows it, as one connector device](decisions/0035-any-mcp-app-connects-after-the-owners-sign-in.md)
- [0036 The desktop app signs in to Cortex through the browser, as a browser device of its own](decisions/0036-the-desktop-app-signs-in-through-the-browser.md)
- [0037 A board moves between a computer and Cortex as a new board, and the old one goes off before the new one comes on](decisions/0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md)
- [0038 A machine works for every board of one server, with a store for each, and its owner manages the boards there](decisions/0038-a-machine-works-for-every-board-of-one-server.md)
- [0039 On a cloud board a task can run on any machine: the board picks one when it starts, and the machine asks before it does](decisions/0039-any-machine-cortex-picks-and-a-machine-asks-before-it-starts.md)
- [0040 A project moves to another board of its server whole, by a journal, and leaves only pointers](decisions/0040-a-project-moves-between-boards-whole-by-a-journal.md)
- [0041 Cortex is the only server, and every computer, its own included, is a runner of it](decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)
- [0042 A runner of Cortex keeps no copy of a task: its agents' calls go to Cortex, and its work comes with the task](decisions/0042-runners-pass-every-call-through-to-cortex.md)
- [0043 A whole Cortex moves to another host by one copy, the old one goes off first and stays a week to move back to](decisions/0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md)
- [0044 Cortex decides every run of work without a task, and Any machine picks one for each run](decisions/0044-cortex-decides-every-run-of-work-without-a-task.md)
- [0045 Cortex brings old boards in by reading their folder, and boards go between servers as files](decisions/0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)
- [0046 A machine's trust belongs to its credential, and the owner approves by flagging or planning a task](decisions/0046-machine-trust-is-a-property-of-its-credential.md)
- [0047 Machines say what happened in their checkouts, and Cortex keeps what it hands them](decisions/0047-machines-are-the-source-of-truth-for-their-activity.md)
- [0048 A machine starts a task's work only under a short grant Cortex gave it over the connection open now](decisions/0048-the-start-lease.md)
- [0049 A Cortex on this computer reaches GitHub with its `gh` until an app is connected, and keys a folder by its repository](decisions/0049-a-local-cortex-uses-this-computers-gh.md)
- [0050 The boards of a server share one set of settings](decisions/0050-the-boards-of-a-server-share-one-set-of-settings.md)
- [0051 One permission says which of the owner's devices manage Cortex](decisions/0051-one-permission-says-which-devices-manage-cortex.md)
- [0052 Cortex has one backup for all its boards](decisions/0052-cortex-has-one-backup-for-all-its-boards.md)
- [0053 One yes on the board starts all the tasks an agent flagged](decisions/0053-one-yes-starts-the-tasks-an-agent-flagged.md)
- [0054 A task can run on some machines, or on any but some](decisions/0054-a-task-can-run-on-some-machines-or-on-any-but-some.md)
- [0055 PR reviewers read everything, but not strangers' comments](decisions/0055-pr-reviewers-read-everything-but-strangers-comments.md)
- [0056 An agent on a machine may pass on the owner's yes, where the owner switched it on](decisions/0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md)
- [0057 Cortex updates itself as a service, and comes back by itself when the new version doesn't start](decisions/0057-cortex-updates-itself-and-comes-back-by-itself.md)
- [0058 One switch moves this computer between the app and the background service](decisions/0058-one-switch-moves-this-computer-between-the-app-and-the-service.md)
- [0059 Tasks move to another board without their project, into one that board has](decisions/0059-tasks-move-to-another-board-without-their-project.md)
- [0060 The image starts a newer release from its volume, so a hosted Cortex updates itself too](decisions/0060-the-image-starts-a-release-from-its-volume.md)
- [0061 One list of commands behind the CLI and MCP, and a yes on the board for the riskiest](decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md)
- [0062 The desktop app takes a few commands, on a socket only its user can open](decisions/0062-the-desktop-app-takes-commands-on-a-socket-of-the-user.md)
- [0063 Pull requests run what they affect, and main runs everything every hour](decisions/0063-pull-requests-run-what-they-affect-and-main-runs-everything.md)
- [0064 A planning session for several tasks runs where the user picks, and hands nothing over](decisions/0064-a-planning-session-for-several-tasks-hands-nothing-over.md)
- [0065 A merge to main starts the full run, and GitHub's schedule doesn't](decisions/0065-a-merge-starts-the-full-run.md)

### Reference

- [Style reference](reference/style.md): where the UI's styles come from in T3 Code

### Research

- [Rewriting in Rust with GPUI](research/rust-gpui-rewrite.md) (2026-11): feasibility, performance, look and feel, installing, effort
- [Running tasks on Claude's cloud agents](research/claude-cloud-agents.md) (2026-12): ways to start one, a machine's duties, provider or place, cost, terms
