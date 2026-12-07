# Plan limits

Board task: #254.

How much of each subscription's quota is left: Claude Code's 5-hour and weekly windows, Codex's, and Antigravity's for
each model group. The board reads them from each provider's own CLI on this machine, under the user's own login, through
what the CLI documents for its own clients. The Stats page shows them in its Plan limits section.

> [!IMPORTANT]
> Only documented interfaces are used: `agy usage --json`, Codex's app-server `account/rateLimits/read` and Claude Code's
> `get_usage` control request. The board never reads a login's token, never calls a provider's quota endpoint itself
> and never decodes a CLI's private files.

## How it works

`GET /api/provider-limits` (`apps/server/src/http/routes/system.ts`) answers `ProviderLimitsResponse`
(`packages/contracts/src/providerLimits.ts`): one `ProviderLimits` per **enabled** provider, in the user's Providers
order, and `refreshAfter`. `?refresh=1` reads again. `integrations/providerLimits.ts` does the reading.

### Sources

| Provider    | Asks                                                                                         | Windows                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `claude -p --input-format stream-json --output-format stream-json --verbose`, with one `get_usage` control request on stdin | `five_hour`, `seven_day`, each `model_scoped` entry (`Weekly <model>`), and extra usage when it is on (`spend`, with "$x of $y")          |
| Codex       | `codex app-server`: `initialize`, then `account/rateLimits/read`                             | `primary` and `secondary`, told apart by `windowDurationMins` (a 5-hour and a weekly one; Free and Go plans have a monthly primary), and `individualLimit` |
| Antigravity | `agy usage --json` (agy 1.5.22 or later)                                                     | Each model group's buckets (`Gemini Models`, `Claude and GPT models`), its `5h` and `weekly` windows                                      |
| Copilot CLI | Nothing: it reports no quota                                                                 | None (`unsupported`)                                                                                                                     |

Claude Code's request sends no prompt, so nothing is billed and no session file is written; the CLI answers and exits
when stdin closes. Codex's app-server doesn't exit by itself, so it is ended once the answer is in
(`codexAppServer.ts`, shared with the model scan).

Each window is `{ id, kind, label, group, usedPercent, resetsAt, note }`. `usedPercent` is the share of the window's
allowance used, 0 to 100, to one decimal place: Antigravity's `remaining_fraction` is turned around, and Claude Code's
and Codex's percentages are taken as they are. `resetsAt` is null when the window hasn't started: agy then reports a
reset at the Unix epoch, and Claude Code a `five_hour` of null. Windows are ordered by group as the CLI gave them,
then 5-hour, weekly, monthly.

### Statuses

| Status        | When                                                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ok`          | Read. `windows` has what the CLI reported.                                                                                       |
| `signedOut`   | Codex answers that it needs a login; agy says to sign in; Claude Code has no subscription (`subscription_type` null, which an API key gives too). |
| `unsupported` | Nothing to read: Copilot CLI, or a plan the CLI reports no limits for.                                                            |
| `outdated`    | The CLI is too old to report them: agy without `usage`, a Codex without the method (-32601), a Claude Code that doesn't know `get_usage`. |
| `error`       | Anything else: the CLI isn't on PATH, timed out (20 seconds) or gave an error. `message` says which.                               |

`message` says what to do for every status but `ok`.

### Freshness

Nothing is polled. A provider is read when the page asks, and its answer is kept for five minutes
(`PROVIDER_LIMITS_CACHE_MS`), keyed by the CLI path set for it, so a changed path reads again. A read still running is
joined, never started twice. `?refresh=1` reads every provider again, at most once a minute
(`PROVIDER_LIMITS_REFRESH_MS`): a refresh asked for sooner is answered from the cache, and `refreshAfter` says when the
next one may read.

Only this machine's CLIs are read. A connected machine's logins aren't.

### The sandbox

The isolated sandbox reads no real login: `PUT /api/demo/provider-limits` (`http/routes/demo.ts`) sets what the route
answers instead, and `scripts/sandbox.ts` sets `src/dev/providerLimitsDemo.ts` for the `showcase` and `stats` seeds.
`{ providers: null }` reads the CLIs again.

### Tests

Recorded answers are in `apps/server/src/integrations/fixtures/limits/` (agy 1.5.24, codex-cli 0.174.0 with its ids
replaced, Claude Code 2.1.333 signed in and with an empty home). The probes (`ProviderLimitProbes`) are injected through
`IntegrationOverrides.providerLimitProbes`, and the test harness finds no CLI, so no test starts one.

## Decisions

- **The CLIs' own interfaces, not their endpoints.** T3 Code reads the same three. It copies agy's token file into a
  home of its own; the board runs `agy usage` as the user instead, so it never touches a token.
- **Read on demand.** Limits matter when someone looks; a background poll would start three CLIs every few minutes for
  nobody.

## Code map

| What                     | Where                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| Types and constants      | `packages/contracts/src/providerLimits.ts`                                                |
| Readers, cache, refresh  | `apps/server/src/integrations/providerLimits.ts`                                          |
| Codex's app-server       | `apps/server/src/integrations/codexAppServer.ts` (`codexRateLimits`)                      |
| Route                    | `apps/server/src/http/routes/system.ts`; the sandbox's in `http/routes/demo.ts`           |
| Sandbox data             | `apps/server/src/dev/providerLimitsDemo.ts`                                               |
