# GitHub PRs

PR links on GitHub and GitHub Enterprise show their live state on the card (open, draft, merged, closed,
checks, review, conflicts), and problems surface under **Needs attention**. A task in Review can merge
its PR, or turn on auto-merge, from the board. The board calls GitHub's GraphQL API through a GitHub App of its own
([Cortex](cortex.md#github), [ADR 0034](../decisions/0034-cortex-reaches-github-through-its-own-app.md)), or with the
token the user's `gh` CLI holds ([ADR 0006](../decisions/0006-github-graphql-via-gh-token.md)): on the user's own computer
while no app is connected ([ADR 0049](../decisions/0049-a-local-cortex-uses-this-computers-gh.md)), and on a runner,
which has no app. GitHub is one git host kind behind the `GitHost`
interface and the `GitHosts` registry ([ADR 0014](../decisions/0014-git-hosts.md)): the poller, the merges and
Sail are host-neutral and reach GitHub only through it.

## How it works

### Links

`link` (MCP) or **Add link** (panel) classifies a value (`packages/contracts/src/links.ts`). Any
`https://<host>/<owner>/<repo>/pull/<n>` URL becomes a `pr` link with `ref = {host, repo, number}`, so
Enterprise PRs parse like github.com ones. Azure DevOps and Bitbucket PR URLs are `pr` links with no
ref: shown, never polled.

Migration `008_enterprise_pr_links` (a code migration in `db/codeMigrations.ts`, since SQLite can't
parse URLs) gave a ref to links stored before this, as plain URLs or ref-less PRs.

### Hosts and sign-in

Every call goes out under one login, a `GithubLogin` (`githubLogins.ts`), which `createGithubHost` asks for at each call:
the token, the status, the hosts it reaches, whether it may merge, its rate limits, whose comments are the board's own and
what its errors say to do all follow it. Which one Cortex uses, and what Settings shows of it, is in
[Cortex](cortex.md#github): its app, with a token for one repository at a time, or this computer's `gh`. A runner always
uses `gh`. What follows is `gh`'s.

- The poller only asks hosts a git host kind serves (`GitHosts.forHost`, `integrations/git/gitHosts.ts`). For GitHub
  that is github.com, `*.ghe.com`, a host with a `github` DNS label (`github.example.com`; `GITHUB_HOST.claimsHost`
  in `packages/contracts/src/gitHosts.ts`), or any host `gh` is signed in to. A link to `/a/b/pull/1` on some other site
  is never sent anywhere.
- And only hosts `gh` is signed in to, since that's where its token is sent. `gh auth status --json
  hosts` and `gh --version` are read every 10 minutes (`githubStatus.ts`): the CLI and its version, then each host and
  its active account, whatever its state, since that is whose token `gh auth token` gives out. Only where `gh` marks none
  active is it the one in the best state (working, then rate-limited, then unreachable).
  `GET /api/integrations/status` returns them as `gitHosts`, one `GitHostStatus` per kind. A `gh` too old for `--json` falls
  back to the exit code of `gh auth status`, which can't name hosts, so only github.com is used then.
- The token is `gh auth token --hostname <host>`, kept in memory for five minutes (`githubApi.ts`).
  A 401 on a cached token asks `gh` once more before failing. Once a status read finds `gh` signed in as another account
  (`gh auth switch`), as opening Settings › Source control & issues › GitHub does, the token and the rate limits of the one before are dropped, on
  every host (`madeFor` in `githubLogins.ts`). The boards of one Cortex share that status (`BoardScope.gitLogins`), so
  what one of them sees changes the login of all. A `gh` too old to list its accounts is followed when the token is
  read again.
- **A used-up rate limit isn't being signed out.** `gh auth status` checks a login by calling the API, so when the
  account's limit has run out it calls the token invalid (`HTTP 403: API rate limit exceeded`). `parseGhAuthStatus`
  marks such a host `rateLimited`, and `createGhStatus` confirms it with `gh api rate_limit --hostname <host>`. That
  call doesn't count against the limit, and only a token the host accepts gets an answer. Once confirmed, the host
  stays signed in (its token may still go there) with `GitHostAccount.rateLimit` = `{ resource, resetAt }`. If the
  call fails, the host is signed out as before. The status is read again once the reset has passed.
  `requireSignedIn` doesn't refuse the host for it: it hands the limit to `githubRateLimits` (`core` → `rest`,
  `graphql` → `graphql`; other resources aren't seeded), so only the requests that spend that limit are refused, with
  "GitHub API rate limit reached on github.com, resets at HH:MM" rather than "run `gh auth login`" (see Rate limits
  below). REST and GraphQL count separately, and nearly every action (reviews, merges, threads, the poll) spends
  GraphQL, so a used-up `core` holds only the REST reads (milestones, branch rules, compares). `gh repo create`, which
  runs outside the API client, checks `exhausted(host, "graphql")` itself, as gh makes the repo over GraphQL. The status says the host is signed in, with which limit it is and the reset
  time.
- **A network error isn't being signed out.** With no network (the first seconds after a resume from sleep, say),
  `gh auth status` can't check a login either, and reports `state: "error"` with the connection error
  (`dial tcp …: connection refused`, a DNS failure) or `state: "timeout"`. An error that doesn't start with
  `HTTP 4xx` means the host never judged the login (no answer, or a 5xx during an outage), so `parseGhAuthStatus` keeps that host signed in with
  `GitHostAccount.unreachable: true`: gh still holds the login, so its token may still go there (ADR 0006), and an
  action fails with the real network error rather than "run `gh auth login`". A bad token (`HTTP 401`) still signs the
  host out. While any host is unreachable, `ensure()` reads the status again after `GH_STATUS_RETRY_MS` (30 s) instead of 10 minutes. And before
  `requireSignedIn` refuses a host gh could serve on a cached status, it reads the status once more, so one bad check can't lock GitHub
  out until the next. Settings shows these states on the host's row while `gh` is the login in use.

### Rate limits

`apps/server/src/integrations/git/githubRateLimits.ts` reads the `x-ratelimit-limit/remaining/used/reset/resource` headers
of every answer to the board's own requests, per host and resource (REST spends `core`, the poll spends `graphql`):

- **Who spent it.** The board counts its own calls in each window. When an answer shows a limit used up, it logs once:
  `[github] core limit used up on github.com (5000/5000, resets 19:54); the board made 212 of those calls`. The first
  number is GitHub's own count for the account, so what the board didn't make came from elsewhere, usually agents'
  own `gh`.
- **Not sending what would be refused.** Until a used-up limit resets, `createGithubApi` refuses requests that spend
  it on the spot (`GithubApiError` `rate_limited`, with `resetAt`), rather than send another call GitHub would only
  refuse. A secondary limit's `retry-after` holds requests back the same way.
- **Easing off.** Below a tenth of the poll's limit left (`LOW_WATER`, `GitHost.pollBudgetLow`), the poller reads only
  hot PRs until the reset, and logs once that it is doing so.
- A rate-limit failure carries when the limit resets (`GitHostError.resetAt`, from `retry-after` or
  `x-ratelimit-reset`), and wrappers keep it (`toAppError`). `rateLimitOf(error)` finds it, which is how Sail
  defers the run to the reset rather than fail it ([sail.md](sail.md#runs)).

### Polling

`apps/server/src/integrations/git/prPoller.ts`, which reads each batch with the host's `readSnapshots` (GitHub's GraphQL
query and mapping are `githubSnapshot.ts`):

- **A task that runs on a connected machine** is polled by the board like any other: the machine keeps no copy of it,
  and the board's Sail reviews, fixes and merges its PRs ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)).

- A tick every 20 seconds picks the `pr` links that are due (`prIsDue`, `integrations/git/prPolling.ts`), groups them
  by host and repo, and reads each group with one aliased query (`pollQuery`: `pr0`, `pr1`, … with numbers as
  variables), at most 25 PRs a query and 4 queries at a time. A link is due once its tier's interval has passed since
  `syncedAt` (a little early, so a tick doesn't just miss it). Each cycle that sends queries logs how many PRs and
  queries it used (`debug`).
- **Tiers** (`prTier`), by how likely the PR is to change. Warm is `PR_POLL_INTERVAL_MS` in contracts, which Settings names too:

  | Tier | Every | PRs |
  | ---- | ----- | --- |
  | hot  | 20 s  | never read; checks `pending` (a required one not reported yet included) or optional checks running; linked or updated on GitHub (`updatedAt`) in the last 10 minutes; its task's panel is open |
  | warm | 2 min | other open and draft PRs |
  | cold | 30 min | merged and closed PRs, whoever is looking |

- **Right away.** A PR link added over REST or MCP is read at once (`prLinked` → `pollLink`, which honours **Keep pull requests up to date**). When a task panel opens, and every 20 s while it stays open and visible, the web calls
  `POST /api/tasks/:id/view` (`useTaskView`): the server reads the task's PR links that were last read more than 15 s ago
  and treats the task as open for 40 s, so its PRs are hot even if they're otherwise warm.
- **After a merge.** A merge changes whether the other PRs into the same branch still merge cleanly, and GitHub works that
  out anew only when asked, answering `unknown` until it has. So when a read finds a PR just merged, whoever merged it, the
  open PRs into its base (and those stacked on it, `sharesBase`) are read 2 seconds later, and the ones still `unknown`
  again after 5, 15, 30 and 60 seconds more (`AFTER_MERGE_READS_MS`); then they are left to their tier. Another merge
  into the same base starts this over, so a run of merges costs one set of reads. One already being read when its turn
  comes is read again as that read ends, which may have begun before the merge. Batches and direct reads (**Refresh**, a
  merge's own) can overlap: each is stored as of when it was asked (`links.readStamp`, the link's `syncedAt`), and one
  asked before the one stored is dropped, however late it comes back. When a head or a change was first seen (`headSeenAt`,
  `PrChanges`) is when its read was stored, so a slow read shortens no wait that runs from it. Low on requests, it stops. Sail
  looks again after each read.
- **Back-off.** A PR GitHub can't find, or a host that answered with a rate limit or a refused token, is left alone
  for the warm interval (2 minutes) rather than asked again every tick.
- A PR GitHub can't find comes back as an error on its alias; the rest of the batch is stored, and
  the error is logged once per link. A rate limit or a refused token stops that host for the rest of
  the poll and is logged once per host.
- Skipped when **Keep pull requests up to date** is off in Settings, or the server isn't signed in to GitHub (no app connected, and no
  `gh` or one signed out everywhere).
- **Refresh** on a link (`POST /api/links/:id/refresh`) reads it now and reports why it can't (no
  app connected or `gh` missing, not signed in to that host, no project with the repository, GitHub's error). The [PR row](#the-pull-requests-row)'s menu has it, as
  "Refresh, checked 23s ago" (`checkedAgoLabel`, from the link's `syncedAt`).

### The snapshot

`mapPrSnapshot` turns a PR and its repository into a `PrSnapshot`:

| Field              | Values                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| `state`            | `merged`, `closed`, `draft`, `open`                                                                |
| `checks`           | From the head commit's status check rollup, counting only the checks the base branch requires for this PR (`isRequired(pullRequestNumber:)`), as GitHub's merge box does; with none required, every check counts. Only each check's newest run counts (the rollup also lists runs a newer one replaced, e.g. cancelled by `cancel-in-progress` or re-triggered by a PR edit): a check is its name within its workflow (or within its app, for runs outside a workflow), and the highest run `databaseId` wins; runs without a name and status contexts are kept as they are. `failing` if one failed, errored, timed out, was cancelled, needs action or went stale (never finished within 14 days); else `pending` if one is running or expected; else `passing`; `none` without checks. Also `pending` while a required check [hasn't reported](#required-checks-that-havent-reported) |
| `optionalChecks`   | When some checks are required: how many of the others are `pending` and `failing`, so an optional workflow that is still queued doesn't hold `checks` at pending. Absent when there are none. They count as optional while a required check that waits for them isn't listed yet |
| `mergeState`       | GitHub's `mergeStateStatus`, lowercased (`clean`, `unstable`, `has_hooks`, `blocked`, `behind`, `dirty`, `draft`, `unknown`) |
| `reviewDecision`   | `approved`, `changes_requested`, `review_required`, or none                                        |
| `mergeable`        | `mergeable`, `conflicting`, `unknown`                                                              |
| `baseRef`          | The branch it merges into                                                                          |
| `defaultBranch`    | The repository's default branch, to say when the PR of a task that never checks with the user goes into another one        |
| `baseRefGone`      | `true` once the branch it goes into was deleted; otherwise absent                                  |
| `mergedAt`         | When it merged, by the host                                                                        |
| `tookWork`         | `true` when the merge took the task's work into the target the task had then ([Finishing on merge](#finishing-on-merge)); otherwise absent |
| `reachedDefaultAt` | When the branch it merged into reached the default branch ([Finishing on merge](#finishing-on-merge)) |
| `autoMerge`        | The method auto-merge will use, or null when it's off                                             |
| `mergeMethods`     | The repo's allowed methods (`merge`, `squash`, `rebase`)                                           |
| `autoMergeAllowed` | Whether the repo allows auto-merge                                                                 |
| `canMerge`         | The signed-in account has `WRITE`, `MAINTAIN` or `ADMIN` on the repo                               |
| `headOid`          | The head commit, checked again before merging                                                      |
| `isCrossRepository` | Whether the head branch is in a fork; Sail's PR review skips those                           |
| `reviews`          | The last 20 submitted reviews, oldest first: `id` (databaseId), `author`, `state`, `submittedAt`, `own` (`viewerDidAuthor`), `trusted`, `hasBody` (it has a summary: a reply on a thread is an empty commented review), `marked` (its first line carries Sail's or a fix session's mark, `isSailMarked`) and `commitOid` (the head it was submitted on) |
| `reviewComments`   | Comments on the last 30 review threads that aren't resolved and that the signed-in account didn't answer last (the last 5 of each), oldest first: `id`, `author`, `createdAt`, `reviewId`, `own`, `trusted` |
| `reviewThreads`    | Those threads that aren't resolved: `id` (node id), `canResolve`, `lastCommentId`, `ownLast`, `lastReviewId`, `lastAuthor` and `lastTrusted` (the newest comment, whether it is the signed-in account's, the review it is in, who wrote it, `""` for a deleted account, and whether they are `trusted`). `unansweredThreads` (contracts) lists the ones whose newest comment isn't the account's, counting Fix PRs' trusted bots as trusted; `get_task`'s PR line shows them, `isStalledPr` reads them, and `approvalBlock` says why an approval is missing |
| `unresolvedThreads` | How many of the threads read aren't resolved                                                     |
| `conversationComments` | The last 10 comments on the PR's conversation (not inline ones), oldest first: `id`, `author`, `createdAt`, `own`, `trusted`, `marked` |
| `headCommittedAt`  | When the head commit was committed: a conversation comment after it hasn't been answered by a push |
| `noCi`             | `true` when the repository shows no sign of CI ([below](#a-repository-with-no-ci)); otherwise absent, which means "not known" |
| `headSeenAt`       | When the board first saw the PR at its current head. The board's own: `links.setSnapshot` stamps the first read and each move of the head, and keeps it in between |

`trusted` means the author is an `OWNER`, `MEMBER` or `COLLABORATOR` of the repository. The poll reads one comments
connection per thread, and one for the conversation: each connection is a request in GitHub's rate-limit cost, and the
poll reads up to 25 PRs every 20 seconds. It reads the bodies of reviews and conversation comments only to set
`hasBody` and `marked`, and never keeps them; it reads no thread bodies. Bodies cost no rate-limit points, only
download: measured on this repository's PRs, one PR costs 1 point before and after, ten cost 3 before and 4 after,
and 25 cost 9 either way, while the answer for 25 grew from about 43 KB to 141 KB, mostly long review summaries. What resolving a thread needs (its first comment, its newest comment's body to match
Sail's marked reply with `parseSailReply`, the PR's newest 100 commits) is read fresh by `reviewThreads(ref)`
(`ReviewThreadDetail`), only when there is a thread to look at, and never goes into a prompt.

`optionalChecks`, `mergeState` and the last fourteen are optional, so snapshots stored by the old `gh pr view` poller still parse (and offer
no merge until the next poll). `links.setSnapshot` stores the snapshot, and publishes the card only
when it changed. `headSeenAt` is in the snapshot, not in `PrChanges`, so the web can show the checks wait. A first read
(a new link, a restored board) counts from then. A snapshot stored before the field existed takes `PrChanges.newHead`, else the link's creation.

### A repository with no CI

GitHub reports no checks for a moment after a push, so `checks: none` doesn't say whether any will come. `noCi`
(`integrations/git/githubNoCi.ts`) does, and shortens the [merge gate's](../guide/sail.md#merge-ready-prs) wait from 10 minutes to 1.
It is set when all of these hold:

- there is no `.github/workflows` at the PR's head, its base branch's tip or the default branch's tip, so a first
  workflow counts as soon as it is added, also when the PR itself adds it;
- the head commit, still the one the poll read, has no check suite and no status;
- neither do the heads of the last 10 other PRs or the last 10 default-branch commits, and there is at least one other
  PR to judge by. CI from another app has no workflow file, but leaves these.

Anything unknown leaves it out: a failed or partial answer, a repository's first PR. `file(path:)` answers a missing path
with a `NOT_FOUND` error, and only that error counts as "no workflows", never a bare null.

`readSnapshots` and `readSnapshot` ask with one more query per batch (`RepositoryCi`, 1 rate-limit point), only when the
batch has an open PR without checks, and not while the GraphQL allowance runs low. A failure never costs the poll its
snapshots. Nothing is cached, since the gate relies on evidence read after its wait.

**Known gap:** CI that only posts commit statuses, added since the last PR, isn't seen on its first PR if it takes over a
minute to report.

### Required checks that haven't reported

GitHub lists a check on a commit only once it was created. A job that waits for others (this repository's `check
(ubuntu-latest)`) isn't there until they finish, so the listed checks alone would read `passing` too early. A check the
base branch requires that isn't listed counts as `pending`, as GitHub's merge box says "Expected"; a required check that
failed still wins (`integrations/git/githubRequiredChecks.ts`).

- The names come from REST: the branch's rulesets (`rules/branches/<base>`) and its classic branch protection
  (`branches/<base>`, which any reader gets; GraphQL's `branchProtectionRule` is null for anyone but an admin). Sail's
  [Review PRs](sail.md#other-peoples-prs) reads them the same way, through the same cache.
- A rule can accept a check from one app only. One of the same name from another app doesn't count, so the required one is
  still missing. GitHub doesn't give the app of a commit status, so there its own `isRequired` decides.
- The poll reads them only for an open PR that would be `passing` while its `mergeState` is `blocked`, or `unknown` as just
  after another PR merged, and not while the REST allowance runs low. A branch's answer is kept for 5 minutes and a failure for 1, so the poll costs at most two requests
  per branch in that time.
- While the allowance is low or a read fails, the branch's last good answer stands in for up to an hour.
- With no such answer, or when the PR has 100 checks or more (the poll reads one page), other checks still running count
  as what blocks a `blocked` merge, unless a review does (`review_required`, `changes_requested`). A failure never costs the
  poll its snapshot.

With every required check in, `checks` is `passing` though GitHub may block the merge for another rule: the row and the
card's tooltip then say so ([below](#the-pull-requests-row)).

### Reviews by Sail

The poller's snapshot (`state`, `headRef`, `headOid`, `isCrossRepository`) is what the **Review PRs** automation
reads: it reviews an open (or, if asked, draft) PR once per head commit. The reviewer reads the PR (its overview,
files, paged diff and comments) through the board's [run tools](sail.md#run-tools), which read GitHub's REST API
with the same login through `GitHost` (`integrations/git/githubReads.ts`); it has no `gh` of its own. `postReview` posts the result with
that login as one review with `event: COMMENT` (`addPullRequestReview`), after checking the PR's live head is the
commit that was reviewed; inline comments GitHub refuses (a line outside the diff) go into the body. When GitHub
answers a post with an error, `postReview` looks for the review among the account's own at that head
(`findPostedReview`, starting with the review header) before reporting the failure, so a review that landed counts as
posted. Its errors read "GitHub couldn't post the review: …" and keep their reason (`GitHostError`), which
`isTransientHostError` (also used by the epic merge) reads to tell what is worth another try. Sail reaches all of
this through `ctx.gitHosts` (`gitHostActions`), which sends each call to the host the PR is on. See
[Sail](sail.md#automations).

**Fix PRs** reads `checks`, `mergeable`, `reviewDecision`, `reviews`, `reviewComments`, `conversationComments` and
`headCommittedAt` to decide when a PR needs fixing. Sail posts under the same login, so it leaves out what `own`
marks, except the user's own words in summaries and conversation comments, which `marked` tells from Sail's. It reads `reviewThreads` to find
threads the account answered last, then `reviewThreads(ref)` and `resolveReviewThread` to resolve the ones it replied
it fixed; Review PRs resolves its own threads a later round confirms fixed the same way.

A repository can require every conversation resolved before a merge. When GitHub says the PR is blocked and it has
unresolved threads, the merge gate and the refusal at merge time say "N unresolved review conversations", apart from a
missing approval.

When the approval is what's missing, the threads are often why: a reviewer bot won't approve while its points are
open. `approvalBlock` (contracts, `prThreads.ts`) reads `reviewThreads` of an open PR whose `reviewDecision` is
`review_required` and splits them into **waiting on a reply** (the newest comment is someone else's) and **answered,
waiting on the reviewer** (`ownLast`: Sail or the user replied), naming who spoke last on the waiting ones, three
then "and N more". `approvalBlockReason` puts it in words, and every place uses it: merge_task_pr's refusal ("it still
needs an approving review, and 2 unresolved review threads (@coderabbitai) may be holding it back: 1 waiting on a
reply, 1 answered and waiting on the reviewer"), `get_task`'s PR line (which adds ", N answered review threads waiting
on the reviewer" after the unanswered ones), and the card's PR chip tooltip ([board-layout.md](board-layout.md#links-on-cards)) and
the panel's [PR row](#the-pull-requests-row). A snapshot from before the threads were read gives only the count.

### Attention

An open or draft PR puts the task under **Needs attention** when checks fail (error), changes are
requested, or it conflicts (warnings). "Checks fail" is the `checks` verdict, so a failing optional check
(`optionalChecks`) doesn't raise it when others are required; nor does it hold back Sail's merges or start Fix PRs. Merged and closed PRs never do. The user can [dismiss](task-lifecycle.md#dismissing-flags) each of
the three; a dismissed one comes back when the PR's head commit changes.

### The pull request's row

In the task panel a pull request is a row of [Now](board-layout.md#now) (`PullRequestRow`), not of Links. It is called "Pull
request #87", since the pull request's own title nearly always repeats the task's; when it doesn't, the row has that title
and the number is in the line under it. That line says how it stands in words: its state, merge conflicts, the checks, the
review, "GitHub is blocking the merge" (`mergeBlockedLine`: the checks passed and `mergeState` is `blocked`, with the number of
unresolved threads if there are any; left out when the review or the warning under the line says why), "Auto-merge on". Only what is wrong is coloured there; the icon has the state's colour. Under it a warning line
says [why Sail isn't merging it](sail.md#why-merge-it-isnt-merging), unless a flag on it already
says that. With several pull requests, one row has the reason: the one it is about, else the first (`notMergingLinkId`).

Beside the name is its one action ([below](#merging)); the rest is in its … menu: the action that gave way, **Disable
auto-merge**, dismissing its flag, **Refresh**, **Copy URL** and removing the link.

An open PR with no checks on a task in Review that the board may merge (one that never [checks with the user](task-lifecycle.md#check-with-me), or in an epic with an
integration branch) says "No checks yet, passes at 16:02" until a check reports or the time passes (`useChecksWait`, over
`shownChecksWait` in contracts). Its tooltip says why [the merge waits](sail.md#automations).

### Merging

`prMergeAction(taskStatus, snapshot)` in `packages/contracts/src/reviews/merge.ts` picks the control, the same
order as T3 Code's PR panel. Only a task in **Review** whose PR the account can merge gets one:

1. merged, closed or draft: none;
2. conflicting: none;
3. auto-merge on: "Auto-merge on" in the row, and **Disable auto-merge** in its menu;
4. checks not passing (a required one that hasn't reported included), and the repo allows auto-merge: **Enable auto-merge**;
5. otherwise: **Merge**.

The panel's PR row shows the button; the card shows a merge icon next to the PR chip when
[Merge button on cards](board-layout.md#the-merge-button-on-cards) is on, which it isn't by default. While the PR has something to fix
the slot is Fix in → instead, and Merge is in the row's menu ([below](#fixing-a-pr-by-hand)). Both open
`MergePrDialog`, where the method can be changed. It offers the method last picked for the repo
(`useMergeMethods`, in local storage), else squash, merge, rebase, whichever the repo allows. A rebase of an
integration epic's branch (`epic/…`) isn't remembered (`rememberMergeMethod`): it lands the task PRs' commits one by
one ([GitHub setup](github-setup.md#merging-an-integration-branch)), and offering it next would do that to an
ordinary PR.

`POST /api/links/:id/merge` with `{action: "merge" | "auto" | "disable_auto", method}`:

- Refused before reaching GitHub when the task isn't in Review, the link has no snapshot, the account
  can't merge, or the repo doesn't allow the method.
- Reads the PR fresh: node id, head, `mergeStateStatus`, `isMergeQueueEnabled`. If the head moved
  since the snapshot, it stops with a conflict and refreshes the link, so the user sees the new
  commits before merging them.
- Then `mergePullRequest` with `expectedHeadOid`, or `enablePullRequestAutoMerge` when a merge queue
  is on or auto-merge was asked for and the PR can't merge right away (anything but `CLEAN`,
  `HAS_HOOKS`, `UNSTABLE`). `disable_auto` calls `disablePullRequestAutoMerge`.
- A squash writes the board's own message ([below](#the-squash-commit-message)), read with the PR's commits just
  before the merge. Auto-merge's message is fixed when it is turned on: a commit pushed after that isn't listed in
  it. A merge commit or a rebase keeps GitHub's.
- GitHub's error is shown as is, unless the refresh then shows the PR merged (from elsewhere, or by a merge whose answer
  was lost): that is finished, not failed (`AlreadyMergedError`). The branch is never deleted by the board; the repo may
  delete it on merge.
- Then the link is refreshed. A merged PR then finishes the task the usual way (below).

**One merge per task at a time.** The Merge button, [`merge_task_pr`](#merge_task_pr) and Sail's merges take a claim on
the task first (`services/mergeClaims.ts`, in memory) and refuse a second while one is going, naming the first. A hand-over
to a machine is refused while one is claimed ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)). Before the dialog merges, it asks
`GET /api/links/:id/merge` what else is at work on the task (`integrations/git/mergeBusy.ts`: a hand-over going, a Sail run
queued or running, an agent at work where the task's code is now) and warns, with **Merge anyway**. A task that runs on
a machine merges the same way, on the server. Whether the account may merge comes from `GitHost.mergeAllowed` where the
host has it (the server's app), else the snapshot's `canMerge`; `merge_task_pr` asks it too, once the snapshot's other checks pass.

Merging is UI only, with one exception for agents: [`merge_task_pr`](#merge_task_pr).

### Target branches

Every task's work goes into one branch, its **target**. It decides where the worktree starts, the base its pull request
is opened against, what reviewers compare with, when the task is Done and where Sail merges. `taskTarget(task)` in
`packages/contracts/src/delivery.ts` is the one place that decides it. The first that is set wins:

| `source` | Set on | By |
| -------- | ------ | -- |
| `task` | `tasks.target_branch` | the panel's **Target branch** (Properties), `targetBranch` on `create_task`, `add_to_backlog` and `update_task` |
| `epic` | the epic's `integration_branch` ([Delivery](epics.md#delivery)) | the epic's Delivery menu, `delivery` and `deliveryBranch` |
| `project` | `projects.target_branch` | Settings → Projects → **Target branch** only; no tool sets it |
| `repository` | nothing | the repository's default branch; `branch` is null, as only the host knows its name for sure |

Epics and manual tasks have none of their own. A task in an integration epic with a target of its own leaves the epic's
branch out altogether.

**Setting it.** `Integrations.checkTargetBranch` asks the host whether the branch exists (`GitHost.findBranch`) and refuses
one that doesn't, or that it can't ask about; names are case-sensitive and the board makes no branch for a task.
`services/targets.ts` has the rules the board can tell by itself: a name git and a shell command both take, and not the
branch of another open task in any project of the same repository (`taskOnBranch`: its open pull request's head in that
repository, its `Branch:` after a move between machines, or, once it has started, its T3 thread's branch), nor the
task's own. A move to a project of another repository drops it, unless the move names it again. When a project gets another
repository address, `Integrations.updateProject` saves it and then asks the new repository for the branches the project's open
work goes into (its own target, its tasks' and its epics' existing branches), and says in `note` which are missing or couldn't be
checked; they stay set, as a renamed repository still has them, and nothing starts from or merges into a missing one. A
target sent in the same change is set only when it is there. The epic branches the board made count as existing ones from
then on ([Another repository](epics.md#another-repository)). A project without a repository has no target: losing the address, also
by getting a folder on a machine, removes it, and setting one in that change is refused. The web's picker searches
`GET /api/projects/:id/branches?query=` (`GitHost.listBranches`), since a repository may have more branches than one answer holds.

**Changing it.** Before the task starts anyone may. The branch is part of what the owner approved, so an agent's change
takes the approval back ([Cortex](cortex.md#approval)). Once it has started only the owner can (`byUser`). A
task has started once work on it ever began (`isStarted` reads its logbook), so moving it back to Planned doesn't hand the choice back to
agents. The same goes for everything else that would change where a started task goes (`assertMayRetarget`): another epic, another
project, or the epic's own delivery, whether the board makes that branch or not. Archiving or closing the task first makes no
difference, and a session that only plans the task on a machine hasn't started it. A started task with an unfinished pull request can't be moved by an agent to a
project of another repository at all, as its pull request would stay behind. The board never changes a pull request's
base: until that is done on GitHub the panel says which branch the pull request goes into, and nothing merges it.

**Starting.** Every start takes the target: Start planned (`workspace.prBase`), T3 threads, CLI sessions, custom hand-offs and
runs on a machine. A named branch that is gone from origin stops the start with the reason; only the board's own `epic/` branches are
made again. The prompt names it (`targetBranchLine`), and so does `get_task`, on its `Target:` line (`Delivery:` for an epic's). A machine from
before target branches is sent no task with a named one (capability `targetBranch`, [Fleet](fleet.md#the-machine-api)).

**Reviewing.** The local reviewer's brief and the board's own reviewer compare with `origin/<target>`. Review PRs records
the base each review was read against: a pull request moved to another base is reviewed again at the same head, whole,
and the older verdict doesn't let it merge. The base, and when GitHub last changed it, are read before the reviewer starts
(`GitHost.prBase`) and again as the review is posted: one that isn't the base the review was queued for, or was changed in between, even
if it was changed back, refuses it (`StaleBaseError`), as the diff may have been another; nothing is posted, no round is used,
and the next pass reviews against the base it has now. Only GitHub's own times are compared, so a review that starts seconds after
a change of base counts. A local round notes the branch it was compared with (`TaskReview.targetBranch`) and the commit
(`headSha`); with Review PRs off, a merge into a named branch needs both to match ([Local review](local-review.md)).

**Finishing.** See [Finishing on merge](#finishing-on-merge). **Merging:** who may merge where is
in [ADR 0008](../decisions/0008-autopilot-engine.md), and how in [`merge_task_pr`](#merge_task_pr) and
[Sail](sail.md#automations).

**Limits.** The board's own `epic/` branches start from, and go into, the repository's default branch also when the project
has another default target. A target branch merged into the default one without a pull request can't be told, so the
card's **on …** mark stays.

### Carrying a PR on from another branch

`GitHost.continuePr(ref, head)` opens a pull request from `head` with the base, title, text and draft state of an existing
one, and a line saying which it carries on from; one already open from `head` into that base is taken as it is. The old PR
isn't touched. A machine uses it when it takes over another's task ([Fleet](fleet.md#handover-branches)).

### The squash commit message

GitHub's default squash message stacks every commit's message, so `Co-Authored-By` trailers land in the middle of
it, and an `epic/…` branch is rebase-merged into `main` with those messages as they are. Every squash the board makes
(the panel's Merge and auto-merge, [`merge_task_pr`](#merge_task_pr), Sail's merge into an epic's branch) sends
its own `commitHeadline` and `commitBody` instead, built by `squashCommitMessage`
(`apps/server/src/integrations/git/squashMessage.ts`) from the PR's commits as the host's `mergeTarget` read gives them:

- **Title:** `<PR title> (#N)`, as GitHub's default.
- **Body:** with one commit, its body without its trailers; with several, a `- <subject>` line for each. Merge
  commits (the base merged in, as Fix PRs does) are left out. The body may be empty.
- **Trailers:** each commit's last paragraph when every line of it is a trailer (git's rule), deduped by key
  ignoring case and by value, in first-seen order, written once at the end. `Co-authored-by` and `Co-Authored-By` are
  the same key; the first spelling seen is kept.

The read takes the last 100 commits (`commits(last: 100)`, one GraphQL page, which GitHub caps at 100). A PR with
more gets no body, and its trailers come only from those 100.

This repo's own `main` requires green checks but no approval ([GitHub setup](github-setup.md)), so a green PR is
`CLEAN` and the board can merge it. A required review would leave it `BLOCKED` until someone else approves.

### merge_task_pr

The MCP tool `merge_task_pr(task, method?)` lets an agent (the orchestrator of an epic, say) merge a task's PR into
its [target branch](#target-branches), the default branch when none is set, for tasks the user allowed to be merged that way ([ADR 0008](../decisions/0008-autopilot-engine.md)).
Sail's Merge ready PRs merges flagged tasks through the same `mergeTaskPr`, into the default branch only with **Into main** on (with `expectedHeadOid`, so
only at the head it checked), one PR at a time per repository ([Sail](../guide/sail.md#merge-ready-prs)). The rules
below are `autoMergeVerdict`, which both share.

- **The flag.** `tasks.auto_merge`: null and 0 refuse, 1 allows. It is [Check with me](task-lifecycle.md#check-with-me) at
  **Never**. Set in the REST task update (`autoMerge`) or by an agent with `create_task` / `add_to_backlog` / `update_task` (`checkWithUser: "never"`),
  only once the user has said so. An agent could set it unasked; it is
  trusted like the Sail flag, signs nothing off that a reviewer asked the user ([sign-off](sail.md#sign-off)), and the gate below limits the harm ([ADR 0008](../decisions/0008-autopilot-engine.md)). Epics can't have it. The task detail says it on its `Check with the user:` line, and the task panel's Sail section sets it (**Check with me**).
- **The Merge button needs no flag.** `POST /api/links/:id/merge` (the PR row's Merge, `integrations.mergePr`) is a
  person's click on that PR, so it doesn't ask for the flag, or for the target: the flag is the user's leave for agents and Sail to merge
  without one. The guard lets only the owner at a browser send it (`OWNERS_WRITES`, a page of the server with `local`
  sign-in): an agent's credential gets a 403, so agents merge only through `merge_task_pr`. `mergeTaskPr` judges the task again after asking the host what
  the account may do, and once more (`stillAllowed`) immediately before each merge request is sent: the host runs it
  after its token is in hand, for each method it tries and for the resend after GitHub refuses a cached token
  (`beforeSend` in `githubApi.ts`), so changing Check with me, the task gaining another PR or something starting work
  on it while any answer is on its way stops the merge. The host's answer on what the account may do is about one PR at
  one head into one base: both later judgements require that same PR, head and base, so a PR that replaced it, or a
  new head, is judged afresh by the next call rather than merged on the old answer.
- **Refused** (a `VALIDATION` error with the reason, `autoMergeVerdict` and `mergeTaskPr` in `integrations/git/mergeTaskPr.ts`) for an epic, a
  task without the flag, a task in an epic delivered through an integration branch (Sail merges those), a
  task with no PR, or more than one, not merged or closed, a PR from a fork, a PR into another branch than the task's target, a PR whose base is gone or is another open task's own branch, and whenever `notMergeable`
  ([Sail's gate](../guide/sail.md#merge-ready-prs)) gives a reason: a task the user hasn't approved ([Cortex](cortex.md#approval)), a PR of another repository than the project's, or a project with none (`inOtherRepository`), not in Review, PR not open or a draft,
  local review going or blocking/major findings open, a Review PRs or Fix PRs run going, Review PRs (when on) not
  clean at the head (every reviewer it expects there, named when one is pending or stopped; [several reviewers](sail.md#several-reviewers)) or waiting for [the user's sign-off](sail.md#sign-off), changes requested, checks not passing (or none reported yet: the reason says when that counts as passing, 10 minutes after the head was first seen, or 1 in [a repository with no CI](#a-repository-with-no-ci)), not cleanly mergeable, GitHub saying it is blocked (a required check not reported yet) unless only a review is missing. Also when
  an approving review is still required (with the unresolved threads that may be why, `approvalBlockReason`), the account can't merge, or the repo doesn't allow the method asked for.
- **Busy.** The tool, not Sail's Into main (which runs as its own Sail run), also refuses while anything else is at
  work on the task (`mergeBusy`): "Didn't merge #N's pull request: An agent is at work on #N on engine (a Claude Code
  session; if that is you, call again with self set to every id you linked yourself by: …); merge it once that has
  finished". `self` leaves out the caller's own links, all of them (an agent in T3 Code links its thread and its CLI
  session): the task's own agent is mid-turn while it asks, so it would otherwise never merge. It is the caller's word,
  like `actor`, so the refusal names only the kind of agent, never an id another agent could copy. Only sessions and threads where the task's code is now count (the holding machine's,
  or the board's own): one left busy on a machine the task moved from isn't refreshed any more. A second merge of the task is refused by the
  [claim](#merging).
- **Workflow files.** GitHub refuses a login that may not write `.github/workflows` (an app without the Workflows
  permission, a `gh` token without the `workflow` scope) a merge that changes them. `WORKFLOW_REFUSED` (`prMerge.ts`)
  says so instead of GitHub's raw error, on every merge path.
- **Merging.** `mergeIntoTarget` (`integrations/git/prMerge.ts`) reads the PR fresh with the host's `mergeTarget`, runs `checkSailMergeTarget` with
  `into: "target"` (the base must be the task's target as the board has it at that moment, or GitHub's default branch when
  none is set, still the one the snapshot showed, and still there; a task that goes into its epic's branch is refused), stops with a
  `CONFLICT` and refreshes the link if the head moved, refuses unless GitHub's `mergeStateStatus` is `CLEAN`,
  `HAS_HOOKS` or `UNSTABLE` (so an admin's account never merges past a branch rule such as a required approval), then calls `mergePullRequest` with `expectedHeadOid` and the
  method (asked for, else `pickMergeMethod`'s squash, merge, rebase). The link is refreshed, which finishes the task
  ([below](#finishing-on-merge)); if the refresh failed the tool moves it to Done itself. It notes the merge on the task.
  A PR that turns out to be merged already moves the task to Done all the same, noted as merged already, and the result
  says so (`alreadyMerged`).

### Fixing a PR by hand

Board task: #78. The PR row has one action slot (`prRowSlot` in `packages/contracts/src/reviews/prFix.ts`), in the panel and on
the card. `prProblems(snapshot)` says what is wrong: failing checks, a conflict, changes requested; and only for an open
or draft PR in the base repository (`isCrossRepository` is false) with a `headRef` and `headOid`, as Fix PRs does.

| The PR has                                  | The slot (panel row; card chip)          | In the row's … menu (the card chip's menu)   |
| ------------------------------------------- | ---------------------------------------- | -------------------------------------------- |
| nothing to fix                              | Merge, as above (`prMergeAction`)        |                                              |
| a problem                                   | **Fix in →** (a menu: the targets below) | the Merge or Enable auto-merge that gave way |
| a problem, Fix PRs on for the task, running | **Sail is fixing**                  | Fix in →, and that Merge                     |
| a problem, Fix PRs on for the task, gave up | **Sail gave up**                    | Fix in →, and that Merge                     |

No Fix in → on a Done task (Sail skips them too), an epic (its sessions start from its tasks) or a link with no
repository and number. **Fix PRs on for the task** is its resolution at the task's epic, project or board
(`useSailScope`, `useSailEpicScope`), read only while the PR has a problem. **Running** is a `fix_prs` run for
this link (`fixRunKeyPrefix`, from the task's runs) that is queued or running, or that handed the fix to a T3 thread, a
new one or a nudge into the task's own, which is still working: those runs end at once, so `t3RunWorking` (shared with
Fix PRs, in `packages/contracts/src/sail/runThreads.ts`) reads the thread. **Gave up** is the task's Needs attention reason `fixGaveUpPrefix(n)`. The board can't tell
"Sail is about to fix it" from "Sail has done all it will" without redoing the automation's check in the
browser, so in those states Fix in → stays the primary action.

**Fix in →** offers **T3 Code thread…** (as in the hand-off menu), **Claude Code session…** and **Copilot CLI session…**,
each opening its launch dialog with `fixLinkId` set (`useDialogs().openT3Launch(taskId, fixLinkId)`,
`openSessionLaunch(taskId, harness, fixLinkId)`), and **Copy fix prompt**. The dialogs read `GET /api/links/:id/fix`:

- `manualFix` (`sail/automations/fixPrs.ts`) builds Fix PRs' prompt (`fixPrompt` with `manual: true`) for every
  problem the PR has now, whoever raised it and whether or not Sail has tried it. Review comments and Sail's
  own review aren't listed: the user points the agent at those. Changes requested read the newest trusted review, or tell
  the agent to find it with `gh pr view --comments` when there is none. The scope's **Fix skill** is followed, as for
  Sail's attempts. The response also carries the PR's `branch`, `headOid`, `number` and `problems`. It is a 400 for a
  PR with nothing to fix, as `prProblems` says.
- The prompt differs from Sail's for a user who is watching: no "Sail sent you" or attempt count, the agent may
  ask instead of stopping, replies carry no Sail marker (the reply file is `fix-reply.md`), the agent is told the
  board linked the session, and the push is `git push origin HEAD:<branch>` since the worktree's own branch is a new one.
  The safety rules are the same: never force-push, never push to the default branch, never merge, conflicts by merge.
- **CLI sessions** use the workspace `{mode: "pr_branch", branch}` ([agent sessions](agent-sessions.md#starting-a-session)):
  a worktree on origin's copy of the PR's branch, like Fix PRs' headless runs. The dialog has no "where" choice and needs a
  git repository. The session is labelled "Fixing the PR of #N" and linked to the task.
- **Fix PRs doesn't know about these sessions.** Its check defers only to its own runs and to the T3 threads they started
  (`t3RunWorking`). If a session you started pushes and the checks fail again at the new head while Fix PRs is on, it may
  start an attempt of its own on the same branch. Turn Fix PRs off for the task, or Pause Sail, while you work by hand.
- **T3 threads** start in a new worktree from `origin/<branch>` (the dialog's initial choice, as for an integration epic's
  branch). The dialog never starts a fix in your checkout or an existing worktree (the launch is blocked), since the
  prompt has the agent fast-forward its branch to the PR's when the worktree lacks the head commit. It warns when T3 lists
  no ref for the PR's branch (the worktree then starts from the default branch). The thread is linked to the task.

### Finishing on merge

When a task in Review has every polled PR finished and at least one merged, it moves to Done as actor
`github`. This happens when a poll (or a merge) sees the last PR finish, and when a task enters Review
with its PRs already finished. A task that was reopened needs a PR merged since (`mergedAt`, or one seen merging just now): the
older ones don't finish it again. PRs that aren't polled and were never fetched (other sites, or GitHub hosts the board isn't signed in
to) never hold it back, except on github.com, which always counts (`holdsTasks`): while the login's status is
still unknown, one merge mustn't finish a task whose other PR is open.

A task with a target, its own, its epic's or its project's, finishes only when a PR merged into that branch, or straight into the default one
(`reachedTarget` in `services/links.ts`), in the project's own repository (a project that has lost its address has none, so then nothing finishes it but a person, except on a branch the board made); merged anywhere else, it stays in Review with a note saying where it went. A Done
task whose code isn't on the default branch shows an info **on `<branch>`** mark on its card and panel, and a
[follow-up](agent-handoff.md#follow-up-finished-tasks) starts from that branch (`codeBranch` in `delivery.ts`). Which branch that is was noted as the merge was first seen (`tookWork`), so changing
the target later moves no mark. A merge from before that was noted counts only in the project's repository. It goes once
the branch itself merges: the poller asks the host for pull requests merged from it since (`GitHost.mergesOf`), once per branch and 30
minutes, as that pull request is rarely linked on the board, and stamps `PrSnapshot.reachedDefaultAt`.

## Decisions

- **GraphQL with the login's token, not `gh pr view`.** Batching, Enterprise hosts and merging with an
  expected head need the API. See [ADR 0006](../decisions/0006-github-graphql-via-gh-token.md).
- **No token setting.** The board uses its app, or whichever account `gh` is signed in with per host. Supporting
  a pasted token would mean storing one.
- **Merge only from Review.** A task gets merged once its work is done and reviewed; offering it
  earlier would skip the plan and the local review.
- **Always confirm.** A merge can't be undone from the board, so every merge goes through the dialog,
  from the card too.
- **No branch deletion.** GitHub's repo setting can delete branches on merge; the board doesn't add
  its own.
- **Other hosts are links only.** Azure DevOps and Bitbucket PRs are recognised so they show as PRs, but
  aren't polled.

## Code map

| File                                                     | What it does                                                    |
| -------------------------------------------------------- | --------------------------------------------------------------- |
| `apps/server/src/integrations/git/githubApi.ts`              | API URLs, `gh` tokens, auth status (rate-limited and unreachable logins), GraphQL with error and rate-limit handling |
| `apps/server/src/integrations/git/gitHost.ts`, `gitHosts.ts` | The `GitHost` interface, `GitHostError`, the registry and Sail's actions |
| `apps/server/src/integrations/git/prPoller.ts`               | Polling, back-off, `viewTask`, `pollLink`, `refresh`            |
| `apps/server/src/integrations/git/releasePrs.ts`             | Finds what replaced an epic's closed release pull request       |
| `apps/server/src/integrations/git/prMerge.ts`                | The panel merge, the epic and target-branch merges and their guards |
| `apps/server/src/integrations/git/githubHost.ts`             | GitHub's `GitHost`: merges, reviews, threads, epic PRs, `agentHints` |
| `apps/server/src/integrations/git/squashMessage.ts`          | `squashCommitMessage`: the message a squash the board makes writes |
| `apps/server/src/integrations/git/githubCi.ts`               | GitHub's CI for run tools: a head's checks, a workflow run's jobs, a job's log, rerunning failed jobs |
| `apps/server/src/integrations/git/githubSnapshot.ts`         | `pollQuery`, `mapPrSnapshot`, each check's newest run           |
| `apps/server/src/integrations/git/githubNoCi.ts`             | `noCiQuery`, `hasNoCi`: whether a repository has no CI          |
| `packages/contracts/src/reviews/checksWait.ts`                   | `checksWait`, `shownChecksWait`: how long "no checks" isn't passing yet |
| `apps/server/src/integrations/git/githubLogins.ts`           | `GithubLogin` and which one is in use: the app's or this computer's `gh` |
| `apps/server/src/integrations/git/githubStatus.ts`           | `gh --version` and `gh auth status`, a rate-limited login confirmed with `gh api rate_limit`, the 30 s re-read while a host is unreachable |
| `apps/server/src/integrations/git/githubRateLimits.ts`       | The rate-limit headers per host and resource, the board's share, the low-water mark |
| `packages/contracts/src/gitHosts.ts`                     | Host kind definitions (`GITHUB_HOST`) and `GitHostStatus`       |
| `apps/server/src/integrations/git/prPolling.ts`              | `prTier`, `prIsDue`: how often each PR is read; `AFTER_MERGE_READS_MS`               |
| `apps/server/src/integrations/git/gh.ts`                     | Running `gh`                                                    |
| `apps/server/src/integrations/index.ts`                  | Starts the integrations, `refreshLink`, `mergePr`, `mergeTaskPr` |
| `apps/server/src/integrations/git/mergeTaskPr.ts`            | `merge_task_pr`'s checks and merge into the task's target        |
| `packages/contracts/src/delivery.ts`                     | `taskTarget`, `isNamedTarget`, `codeBranch`                     |
| `apps/server/src/services/targets.ts`                    | What a target may be: `assertTargetName`, `assertTargetBranch`, `taskOnBranch` |
| `apps/web/src/components/task/TargetBranchPicker.tsx`, `targetBranch.logic.ts` | The searched branch picker and the panel's field; what they show |
| `apps/server/src/services/mergeClaims.ts`, `integrations/git/mergeBusy.ts` | One merge per task, and what else is at work on it |
| `apps/server/src/sail/mergeGate.ts`                 | `notMergeable`, the gate shared with Merge ready PRs            |
| `apps/server/src/commands/actions/taskWork.ts`                     | The `merge_task_pr` tool                                        |
| `apps/server/src/services/links.ts`                      | Adding links, `setSnapshot`, `completeOnMerge`                  |
| `apps/server/src/db/codeMigrations.ts`                   | Re-classifying stored PR links                                  |
| `apps/server/src/test/fakeGithub.ts`                     | Fake `gh` and GraphQL API, and `createGithubStack`, for tests   |
| `packages/contracts/src/links.ts`                        | URL and key classification                                      |
| `packages/contracts/src/reviews/merge.ts`                        | `prMergeAction`, `pickMergeMethod`, `MergePrInput`              |
| `packages/contracts/src/derive.ts`                       | `deriveAttention`                                               |
| `apps/web/src/components/board/CardLinks.tsx`, `task/LinksSection.tsx` | PR chips and merge controls on the card and in the panel |
| `apps/web/src/components/merge/MergePrDialog.tsx`        | The merge dialog                                                |
| `packages/contracts/src/reviews/prFix.ts`                        | `prProblems`, `prRowSlot`, `PrFixInfo`                          |
| `apps/web/src/components/handoff/FixPrMenu.tsx`          | The slot hook (`usePrSlot`) and the Fix in → menu items         |
| `apps/web/src/components/handoff/fixPr.logic.ts`         | `prSailState`: Fix PRs' state for the slot                 |
| `apps/server/src/sail/automations/fixPrs.ts`        | `manualFix` and `fixPrompt`, which Fix PRs and Fix in → share   |
| `apps/web/src/components/settings/GithubConnection.tsx` | GitHub's connection in Settings → Source control & issues                |
