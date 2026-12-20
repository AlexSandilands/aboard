# AGENTS.md

Kanban board for coding agents: agents add tasks to a backlog, write plans and move them along over MCP; the web UI
updates live. User-facing docs are the root `README.md` and the guides in `docs/guide/`; docs for changing
the code are the rest of `docs/` (start at [docs/README.md](docs/README.md)).

## Must

- **Never hard-code the product name**, env var prefix, data dir or storage keys. The name lives only in
  the root `package.json` (`name`, `displayName`); code reads it through `BRAND` / `brandEnv()` /
  `storageKey()` / `ACTOR_HEADER` in `packages/contracts/src/brand.ts`. Workspace packages use the
  brand-neutral `@repo/*` scope.
- **Never touch the real data dirs** (`~/.<name>`, `~/.<name>-cortex`, `~/.<name>-runner`), in tests or by hand.
- **PR titles follow Conventional Commits**, like the commits: `feat(web): add favicon options`.
- **Don't run `pnpm dev` or `pnpm desktop` from a worktree.** They run this computer's Cortex on the user's
  real data dirs (`~/.<name>-cortex`, and `~/.<name>-runner` for the runner inside it) and the ports of the
  Cortex the user runs from main (Cortex :4319, its runner :4318, Vite :5317), so this branch's code and
  migrations would run on real data. Use `pnpm sandbox`, which uses a throwaway data dir and free ports; to
  try the Electron shell, `pnpm sandbox --desktop`.
- **No provider gaps.** A new operation or provider must work on every offered provider, or the provider isn't
  offered; a weaker lockdown is a note, never something the user accepts
  ([ADR 0022](docs/decisions/0022-every-offered-provider-runs-every-operation.md)).

## Layout

Each app has its own `AGENTS.md` with the conventions for working in it.

- `packages/contracts`: zod schemas, inferred types and pure helpers shared by server and web. Change
  the contract here first; both apps typecheck against it.
- `apps/server`: REST, SSE and MCP server, in the cortex role (the board's server) or the runner role (a machine's)
  ([AGENTS.md](apps/server/AGENTS.md)).
- `apps/cortex`: starts the server in the cortex role as a cloud host runs it, and its image
  ([AGENTS.md](apps/cortex/AGENTS.md)).
- `apps/web`: the React board ([AGENTS.md](apps/web/AGENTS.md)).
- `apps/desktop`: Electron shell that runs or attaches to this computer's Cortex or runner
  ([AGENTS.md](apps/desktop/AGENTS.md)).
- `skills/<name>/`: the skill and `AGENTS.md` snippet we ship to agents that _use_ the board. Not used
  by the app.
- `scripts/`: repo scripts, run with plain `node`.

## Commands

```sh
pnpm sandbox        # this checkout's Cortex on free ports with seeded data; `pnpm sandbox stop` (.claude/skills/sandbox)
pnpm sandbox --desktop   # the same, plus the Electron shell attached to it (stop closes it too)
pnpm dev            # this computer's Cortex :4319 (its runner :4318) + Vite :5317 (main checkout only, see Must)
pnpm desktop        # pnpm dev + Electron window (main checkout only)
pnpm typecheck      # quick check while iterating
pnpm --filter @repo/server test -- src/services/tasks.test.ts   # one test file
pnpm check          # format:check, lint, typecheck, knip, docs:check, github:check, test: run before saying you're done
```

Commit hooks format, lint and check the commit message; don't bypass them. CI runs the same checks on
ubuntu and windows, so run `pnpm check` before pushing.

## Conventions

- TypeScript strict and ESM. Server and contracts import local files with the `.ts` extension; web uses
  the `~/` alias without extensions. Use `import type` for types.
- Validate at the edges with zod schemas from contracts.
- Comments explain _why_, only where the code doesn't. Match the surrounding density.
- Lint suppressions must be targeted and give a reason:
  `// oxlint-disable-next-line rule -- reason`.
- Commits follow Conventional Commits (`feat(web): …`, `fix(server): …`, `chore: …`).

## Docs

Read the doc for the area before changing it, and update it in the same PR when behaviour changes. The
rules for docs, ADRs and templates are in [docs/README.md](docs/README.md); add new docs to its index
and to this table.

| Changing…                                                                                                                                                                                                                                                                                                                | Read                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Anything cross-cutting: request flow, tables, env vars, guard                                                                                                                                                                                                                                                            | [docs/architecture.md](docs/architecture.md) and [docs/decisions/](docs/decisions/)                                         |
| Several boards on one server: the list, addresses, which board a call is for, what is shared                                                                                                                                                                                                                             | [docs/features/boards.md](docs/features/boards.md), ADRs 0033, 0038                                                         |
| Bringing the old board server's boards into Cortex from its folder; board files, export and import                                                                                                                                                                                                                       | [docs/features/board-moves.md](docs/features/board-moves.md), ADRs 0037, 0045                                               |
| Moving the whole server to a joined machine or another Cortex: the move section, the copy, re-pointing machines, roll back, Move back                                                                                                                                                                                    | [docs/features/server-moves.md](docs/features/server-moves.md), ADR 0043                                                    |
| Moving a project to another board of the same server: the move dialog, what moves, pointers, old numbers, the journal                                                                                                                                                                                                    | [docs/features/project-moves.md](docs/features/project-moves.md), ADR 0040                                                  |
| Statuses, closing, archiving, deleting, numbering                                                                                                                                                                                                                                                                        | [docs/features/task-lifecycle.md](docs/features/task-lifecycle.md)                                                          |
| Plans, steps, the current step, Markdown plans                                                                                                                                                                                                                                                                           | [docs/features/plans.md](docs/features/plans.md)                                                                            |
| Epics: grouping tasks, derived status, bands, epic tools                                                                                                                                                                                                                                                                 | [docs/features/epics.md](docs/features/epics.md)                                                                            |
| Blocks / blocked by, the card lock, dependency lines                                                                                                                                                                                                                                                                     | [docs/features/relations.md](docs/features/relations.md)                                                                    |
| MCP tools, their descriptions or results; the shipped skill                                                                                                                                                                                                                                                              | [docs/features/mcp.md](docs/features/mcp.md)                                                                                |
| Task templates: fields, placeholders, creating from one                                                                                                                                                                                                                                                                  | [docs/features/templates.md](docs/features/templates.md)                                                                    |
| SSE, the board reducer, mutations                                                                                                                                                                                                                                                                                        | [docs/features/live-sync.md](docs/features/live-sync.md)                                                                    |
| Labels: normalizing, colours, filters, the MCP hint                                                                                                                                                                                                                                                                      | [docs/features/labels.md](docs/features/labels.md)                                                                          |
| Column collapse, panel sections, card links, the settings page                                                                                                                                                                                                                                                           | [docs/features/board-layout.md](docs/features/board-layout.md)                                                              |
| Themes, contrast, glass, panel animations, fonts                                                                                                                                                                                                                                                                         | [docs/features/appearance.md](docs/features/appearance.md)                                                                  |
| Board filters, URL params, saved views                                                                                                                                                                                                                                                                                   | [docs/features/saved-views.md](docs/features/saved-views.md)                                                                |
| PR links, the GitHub poller and merging                                                                                                                                                                                                                                                                                  | [docs/features/github-prs.md](docs/features/github-prs.md)                                                                  |
| Ticket systems: ticket links, key patterns, presets                                                                                                                                                                                                                                                                      | [docs/features/ticket-systems.md](docs/features/ticket-systems.md)                                                          |
| Creating tasks from ticket or GitHub issue URLs                                                                                                                                                                                                                                                                          | [docs/features/issue-import.md](docs/features/issue-import.md)                                                              |
| The hand-off menu (copy prompt, new T3 thread), T3 RPC client                                                                                                                                                                                                                                                            | [docs/features/agent-handoff.md](docs/features/agent-handoff.md)                                                            |
| Agent session links, their status, the terminal launcher                                                                                                                                                                                                                                                                 | [docs/features/agent-sessions.md](docs/features/agent-sessions.md), ADRs 0009, 0010                                         |
| Local review rounds, findings, the board reviewer                                                                                                                                                                                                                                                                        | [docs/features/local-review.md](docs/features/local-review.md)                                                              |
| The Electron shell                                                                                                                                                                                                                                                                                                       | [docs/features/desktop.md](docs/features/desktop.md), ADR 0036                                                              |
| Releases: cutting one, the release skill, the release notes format the app reads                                                                                                                                                                                                                                         | [docs/features/releases.md](docs/features/releases.md)                                                                      |
| Tasks on a machine: hand-over, taking back, reassigning, a machine's log of its own Sail, machine-prefixed numbers                                                                                                                                                                                                       | [docs/features/fleet.md](docs/features/fleet.md#held-tasks), ADRs 0016, 0028, 0029                                          |
| Fleet (connected machines): runner, service, install, joining with a code, the connection, updates, logins, each project's folder and checklist, Any machine                                                                                                                                                             | [docs/features/fleet.md](docs/features/fleet.md), ADRs 0015, 0019-0021, 0023, 0024, 0027-0029, 0031, 0038, 0039, 0047, 0048 |
| Cortex, the board's server, in the cloud or on this computer: sign-in (`local`, passkeys, Tailscale and OpenID Connect too), devices, its guard, this computer's runner, `NEEDS_RUNNER`, approving tasks, work without a task, automations agents write, projects by repository address, apps that connect by signing in | [docs/features/cortex.md](docs/features/cortex.md), ADRs 0025-0027, 0030, 0032, 0035, 0036, 0041, 0042, 0044, 0046          |
| Cortex's Docker image, its bucket backups, its Railway setup, and the guide to hosting it                                                                                                                                                                                                                                | [docs/features/cortex.md](docs/features/cortex.md#the-image), [docs/guide/](docs/guide/)                                    |
| Rulesets, required checks, CI job names, Dependabot                                                                                                                                                                                                                                                                      | [docs/features/github-setup.md](docs/features/github-setup.md)                                                              |
| Notifications: the inbox, pop-ups, badges, their producers                                                                                                                                                                                                                                                               | [docs/features/notifications.md](docs/features/notifications.md)                                                            |
| Backup, restore, the dump format, the git backup                                                                                                                                                                                                                                                                         | [docs/features/backup.md](docs/features/backup.md)                                                                          |
| Pasted images: upload, storage, the pill, backups                                                                                                                                                                                                                                                                        | [docs/features/attachments.md](docs/features/attachments.md)                                                                |
| The rich Markdown editor, its round trip and fallback                                                                                                                                                                                                                                                                    | [docs/features/rich-editor.md](docs/features/rich-editor.md)                                                                |
| Sail: automations, scopes, limits, runs, pause                                                                                                                                                                                                                                                                           | [docs/features/sail.md](docs/features/sail.md), ADRs 0008, 0018, 0032, 0044, 0047, 0048                                     |
| Providers, headless drivers, what each CLI can be held to, which provider runs an operation                                                                                                                                                                                                                              | [docs/features/sail.md](docs/features/sail.md#headless-drivers), ADRs 0011, 0012, 0022                                      |
| Suggested changes to prompts and skills, accepting them                                                                                                                                                                                                                                                                  | [docs/features/suggestions.md](docs/features/suggestions.md)                                                                |
| Stats: the weekly trends API, its series and their definitions                                                                                                                                                                                                                                                           | [docs/features/stats.md](docs/features/stats.md), ADR 0047                                                                  |
| Token usage: readers, prices, the Usage section, cost series                                                                                                                                                                                                                                                             | [docs/features/token-usage.md](docs/features/token-usage.md), ADR 0047                                                      |
| Plan limits: reading each provider's quota from its CLI, the cache, the route                                                                                                                                                                                                                                            | [docs/features/plan-limits.md](docs/features/plan-limits.md)                                                                |
| The hidden social network: its tools, feed and art sandbox                                                                                                                                                                                                                                                               | [docs/features/social.md](docs/features/social.md)                                                                          |
| What users can do, how to install, configure or connect agents                                                                                                                                                                                                                                                           | [docs/guide/](docs/guide/) (user-facing) and `README.md`                                                                    |
| UI styles and primitives                                                                                                                                                                                                                                                                                                 | [docs/reference/style.md](docs/reference/style.md)                                                                          |
| Proposals to replace the stack (a Rust or native rewrite)                                                                                                                                                                                                                                                                | [docs/research/rust-gpui-rewrite.md](docs/research/rust-gpui-rewrite.md)                                                    |

## What agents are told

Agents that use the board learn it only from what we ship them, not from these docs. When a change
alters what an agent can do or should do (a tool, its arguments or results, a status, the plan gate,
links, labels, review), update every place that tells them, in the same PR:

| Text                                            | Where                                                                                                                                                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server instructions (sent on connect)           | `instructionsFor` in `apps/server/src/mcp/server.ts`                                                                                                                                                                                                                        |
| Several boards: instructions, `board`, refusals | `boardsInstructions`, `LIST_BOARDS` and `withBoards` in `apps/server/src/mcp/boardRouting.ts`; the line a prompt ends with, `withBoardNote` in `packages/contracts/src/boards.ts`                                                                                           |
| Tool descriptions and argument descriptions     | `apps/server/src/mcp/tools/*.ts`, shared fields in `mcp/shared.ts`                                                                                                                                                                                                          |
| Run tools (headless runs) and their prompt      | `apps/server/src/mcp/runTools.ts`, `workspaceTools.ts`, `resultTool.ts`; `reviewPrompt` in `sail/automations/reviewPrs.ts`; `acpInstructions` in `integrations/acp/driver.ts`                                                                                               |
| Hints in results (Missing links/labels)         | `apps/server/src/mcp/format.ts`; review loop text in `tools/reviews.ts`                                                                                                                                                                                                     |
| How an agent links itself, on each host         | `packages/contracts/src/selfLink.ts`: the registry the prompts, hints and tool text are built from                                                                                                                                                                          |
| The hand-off prompt                             | `taskHandoffPrompt` in `packages/contracts/src/handoff.ts`                                                                                                                                                                                                                  |
| What an agent on a machine is told              | `PASS_THROUGH_INSTRUCTIONS` and the refusals in `apps/server/src/mcp/runnerTools.ts`; the ambiguous-number refusal in `apps/server/src/fleet/runner/route.ts`                                                                                                               |
| What an agent on Cortex is told                 | `CORTEX_INSTRUCTIONS` and the refused tools in `apps/server/src/mcp/cortexTools.ts`; the refusals' wording, `needsRunner` in `apps/server/src/errors.ts`; approval, `approvalLine` in `mcp/format.ts` and `mcp/tools/approvals.ts`; automations, `mcp/tools/automations.ts` |
| What the app the owner talks to is told         | `CONNECTOR_INSTRUCTIONS`, `CONNECTOR_TOOLS`, `ASK_FIRST`, `appActor` and `connectorBoardsInstructions` in `apps/server/src/mcp/connectorTools.ts`; `stop_task` in `mcp/tools/stop.ts`; the confirm page, `confirmPage` in `http/routes/connect.ts`                          |
| The shipped skills and snippet                  | `skills/aboard/SKILL.md` and `AGENTS-snippet.md`, `skills/aboard-automations/SKILL.md`, then `pnpm skill:embed`                                                                                                                                                             |
| The review skill                                | `skills/aboard-review/SKILL.md` and `BUILTIN_REVIEW_SKILL_BODY`                                                                                                                                                                                                             |
| The planning skill and its prompt               | `skills/aboard-plan/SKILL.md`, `BUILTIN_PLAN_SKILL_BODY`, `planTasksPrompt`                                                                                                                                                                                                 |

- Keep them consistent: a tool renamed in one place and not another sends agents to a tool that doesn't
  exist. Beyond the self-link lookups and rules, which `skills.test.ts` checks against the registry, no test ties the
  skill to the tools; it otherwise only checks the review and planning skills against their built-in bodies, and `skills/aboard/` and `skills/aboard-automations/` against the copies embedded in
  `packages/contracts/src/boardSkill.ts`, which the board installs into users' skill folders (`pnpm skill:embed`
  regenerates them).
- If nothing an agent sees changes (UI-only work, refactors), none of these need touching.
- How to write them is in [docs/features/mcp.md](docs/features/mcp.md#writing-tool-descriptions).

## Tracking work on the board

If the `aboard` MCP server is connected, track work in this repo on it; the server explains the
workflow when it connects.
