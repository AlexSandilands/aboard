# 0022 A provider the board offers runs every operation by itself, or isn't offered

Status: Accepted. The digest it names was removed in #E15. Which provider reads the user's own MCP servers was decided
again on 2026-12-24 (#25). Codex confines its file reads in some runs since 2026-12-27 (#293).

## Context

Each operation that runs a model declares what it needs from the provider (`OPERATIONS` in
`packages/contracts/src/operations.ts`), each headless CLI has a table of what it can be held to
(`HEADLESS_CAPABILITIES`), and the resolver only routes an operation to a provider that has every need (ADR 0012).
That made the board honest about gaps, but it left them to the user: with only Codex added, PR review, issue import
and project checklists ran on Codex only when the user picked it for that operation and accepted a warning, and
Orchestrate, Improve, the digest and ticket import didn't run at all. A user with one provider had a board that
partly worked, and had to learn which part.

The first plan for this change answered that with a registry of each provider's limits that the user signed off one
by one, asked again when a limit was added and checked before every run. That turned a gap into something the user
owns. Alex's position (2026-12-01 and 2026-12-03) is the opposite: any provider a user adds should work for every
feature, with the experience close across providers. A provider that can't cover everything isn't supported.

Two facts shape what follows. Codex's read-only sandbox runs isolated (no writes, no network, none of the user's
config) but still reads any file the user can, so it keeps every part of the untrusted lockdown except confining
reads. And the Copilot CLI has no structured output and no isolated read-only run, and has never been tested end to
end.

## Decision

- **No gaps.** A provider the board offers runs every operation by itself, with nothing for the user to choose or
  accept. A provider that can't isn't offered. A new operation has to work on every offered provider, and a new
  provider has to run every operation, before either ships.
- **The user never signs off a gap.** There is no list of limits a user accepts. Work that isn't done yet is the
  board's, tracked as tasks, not the user's. The epic that brings the board there (#282) ends with a proof test whose
  list of operations not yet running on each provider names, per entry, the task that removes it; that list is the
  transition and must be empty when the epic ends. Until then the principle holds for Claude Code; Codex reaches it
  with #289 and #290, Antigravity with #283 (over `agy acp`, every lockdown full); the requests with the user's own
  tools, which only Claude Code's tool rules held, ran everywhere with #285.
- **A weaker lockdown is a note, not a gate.** Each capability a CLI has is graded yes, relaxed or no. Relaxed means
  it keeps the guarantee in part, and the cell carries the sentence a user reads about what could go wrong. A relaxed
  provider counts like any other: typed models, preferred tiers, defaults and fallbacks, in the user's Providers
  order, with no preference for a fully locked-down provider on runs that read strangers' text. Its note is shown on
  the provider's card in Settings → Agents → Providers, and repeated where a run happens on it (the run's detail, the
  import log, the review round). Nothing is accepted and nothing refuses. Codex's `untrusted` is relaxed: it
  confines its file reads only on Linux, from codex-cli 0.180.0 on, in a run without the user's own MCP servers (#293; it
  couldn't at all when this was decided). In any other run, text anyone can write could make it put a local file into
  what it posts, and the note names those runs. This replaces
  the rule that a warned provider runs an operation only when the user chose it for that operation.
- **Grades stay internal.** They live in `HEADLESS_CAPABILITIES` so the resolver can route and the run can carry the
  note. No limit ids, nothing stored in settings.
- **The only thing a user may ever be asked to accept is bypass mode:** a provider that can only cover everything by
  running work that isn't an edit with its permissions off. Every other avenue is explored first, and the case goes to
  Alex before anything is built. No provider needs it today, so there is no acceptance screen.
- **How providers are driven is staged.** One-shot CLIs stay for Claude Code and Codex. Every headless call goes
  through one driver seam (#288, `integrations/agents/headlessExecutor.ts`), and a driver that holds a conversation answers
  the CLI's permission requests from one board policy (#283, for Antigravity over `agy acp`). Codex or Claude Code
  move to a conversation the board answers only where a probe shows a gain (#291). Not the Claude Agent SDK: its docs
  say third-party products must use API keys, not a Claude subscription login.
- **A claim about a CLI is checked on the real CLI** before a table cell changes: by hand, in temp folders, with a
  scratch home for the CLI (`CODEX_HOME`) and never the real data dir. Tests use fake CLIs only (`noRealClis`). The
  commands and results are recorded in [sail.md](../features/sail.md#headless-drivers).
- **The Copilot CLI is hidden until it has been tested.** One flag on its entry in `PROVIDERS` takes it out of the
  Add provider dialog, the Providers list and every list of harnesses the board offers, and a stored setting for it
  reads as off. Its driver, usage reader and session links stay, so a session someone links by hand still opens and
  past usage still reads. Flipping the flag brings it back once it runs every operation.
- **Antigravity's terms.** Section 6 of the Antigravity Additional Terms (read on 2026-12-02, secondhand) permits
  running the unmodified CLI headless and wrapping it over ACP, and prohibits using its OAuth tokens outside the
  official runtime. The board runs `agy` as shipped and never reads its tokens. #292 re-reads the terms before #283
  builds on them.
- **The user's own MCP servers: the user installs, the board chooses** (#285, Alex 2026-12-02). Ticket import and a
  custom automation whose tools name an MCP server read through a server the user set up by hand, in the one CLI they
  want it in, so it doesn't add to the others' context. The board never installs, copies or writes an MCP server into
  any CLI; it only reads each CLI's own list. Such a request runs on **the provider that has the server**, on a machine
  that has it, unless the ticket system or the automation picks a provider. With two that have it, the first one on the
  Providers page runs it; with none, it refuses and names the missing server. A model typed for another provider refuses
  too. Each
  offered provider is held to the tools the rules name: Claude Code by its tool rules; Codex by keeping the user's
  `config.toml` with every other server switched off and only the named tools enabled and approved; Antigravity over
  ACP by passing the server's entry from the user's `mcp_config.json` in `session/new` and answering each call from the
  run's policy. None needs bypass mode for a read-only run, such as a ticket import. Codex's grade is relaxed: it can't
  match a pattern of tool names and keeps every server of the user's on an edit run. Alex decided (2026-12-05) that
  such automations run on it anyway, with the note, rather than refusing: the point is that no provider is held back.
  Antigravity's was relaxed too while its edits ran in print mode, which loads every server of the user's and asks
  before no call; since #299 its edits run over ACP, answered from the same policy, and its grade is full.
- **Remote machines get no compatibility work.** A machine runs the same server, so it follows by being updated.

## Consequences

- Fallbacks follow the user's Providers order alone. Someone with Codex above Claude Code in that order has PR review,
  issue import and project checklists move to Codex on upgrade, with its note on each run.
- A capability table change is a reviewable claim: a "yes" or "relaxed" needs the commands that showed it, and a
  relaxed cell needs a note a user can understand without knowing the capability's name.
- Adding a provider is no longer an entry in `PROVIDERS` alone: it stays hidden until every operation runs on it.
  Adding an operation means making it run on every offered provider, through the driver seam, in the same change.
- Some lockdowns are weaker on some providers, and the board says so where it matters instead of refusing. A later
  task that would need a provider to run without its permissions (bypass mode) for work that isn't an edit stops and
  asks first.
- The user's own MCP servers had a board-wide choice of provider until 2026-12-24: the board didn't know which provider
  had a server, so with several on and none chosen these requests refused. Every machine now reports its CLIs' servers,
  so the board looks instead of asking. The setting is gone (migration 115), and a choice stays where it is used.
- Supersedes the "only when chosen" rule for warned providers in
  [sail.md](../features/sail.md#lockdown-notes); ADR 0012's resolver otherwise stands.
