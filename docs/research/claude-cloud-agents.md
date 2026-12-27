# Running tasks on Claude's cloud agents

**A dated assessment, not a plan.** Written 2026-12-27 for task #527. It asks whether a task could run on an agent in
Claude's cloud, picked in **Runs on** like a machine, so that work goes on with every computer turned off. Nothing here
is built, and no cloud session was started to test it: every claim about Claude's products comes from the public pages
under [Sources](#sources), all read on 2026-12-27. Where they don't say, this says **unknown**. Several of these
products are betas or previews, so check the pages again before acting on them.

## Verdict

**Build the small one, if anything: a hand-off that opens a cloud session for the user to start. Don't make Claude's
cloud a machine.**

- **Small works, with less than we thought.** Claude Code on the web has a [link that opens a new session][prefill] with the
  prompt, repository and environment filled in, documented for "a button in your issue tracker". The user presses
  Enter; the board stores no login and calls no API.
- **It has conditions.** Cortex must be reachable from the public internet, the repository must be on GitHub with a
  `.mcp.json` that names Cortex, and the Claude environment must allow Cortex's address.
- **The owner's Claude connector is the wrong way in.** It has no `link` tool, so the agent couldn't link its pull request, and it
  carries the owner's own tools, `approve_task` and `stop_task` among them. The agent needs a coding agent's credential, and the connector kept out of
  its session ([Reaching the board](#reaching-the-board)).
- **Full fails on Claude Code's cloud sessions.** No documented way lets a server stop one, start one within a lease, make it give up
  a task, or run the board's operations on it. Those are what Sail and the holds rest on.
- **The first look was half right.** Stopping has no documented way. Following does, in part: a cloud session can
  [send its telemetry][otel] to a server of ours, with its tokens, cost and activity.
- **Another product does both.** [Claude Managed Agents][ma] can be followed and stopped from a server. It is billed by API key rather
  than by the plan, and would be a new provider to build and to hold to
  [ADR 0022](../decisions/0022-every-offered-provider-runs-every-operation.md).
- **If the goal is only "my computers are off",** put [a machine](../guide/fleet.md) on a rented computer that is always on.
  It runs today's runner and meets every duty below, with nothing new to build.

## The ways to start one

| Way | Login | Cost | Limits | State |
|---|---|---|---|---|
| **Prefilled link** to claude.ai/code | None on the board; the user's own browser | Plan usage, [no charge for the VM][web] | The plan's | [Documented][prefill], not marked beta |
| **Cloud scheduled task** (formerly routine), started by [`/fire`][fire] | A token per scheduled task, [made only on the web][routines] | Plan usage, then usage credits if on | [30 an hour per task, 100 per account][routines-usage] | Experimental API |
| **`claude --cloud`** | A claude.ai login on a computer | Plan usage | The plan's | [Refused with `-p`][headless], so a server can't create one |
| **Self-hosted environment**, `claude -p --environment` | A claude.ai login, [renewed by hand every 30 days][ci] | Plan usage and your own hosts | Unknown | [Beta, Team and Enterprise only][self-hosted] |
| **[Managed Agents][ma]** | Claude API key | [API tokens and $0.08 per running hour][price] | [300 creates a minute][ma-ref]; how many at once is unknown | Beta |

Notes on two of them:

- **The link** takes `prompt`, `prompt_url`, `repositories` and `environment`. It lists no branch or model. A session starts from the
  default branch unless the user [picks another in the form][start-task], so the prompt must name the branch to work from. Nothing comes back to the board: it learns of the session only when the agent reports it.
- **`/fire`** takes [only a text][fire] of up to 65,536 characters. Repository, environment, model and connectors are fixed
  on the saved task, so it needs one per project, set up by hand. It returns the session's id and address. It has no idempotency
  key, so a retry after a lost answer starts a second session. The text arrives marked as untrusted, and the saved prompt must say to act on it.

Self-hosted environments run on your own computers, so they don't answer the question. GitHub Actions can also
[run Claude Code][actions] with an API key or a plan token; it is outside this question.

## A machine's duties

What a machine does here ([fleet](../features/fleet.md)), and whether each could be met. "Cloud session" means Claude
Code on the web, started by the link or by `/fire`. A "met" for Managed Agents means its API has what the duty needs; the
code on our side would still have to be written.

| Duty | Cloud session | Managed Agents |
|---|---|---|
| **Connect outward as a device that can be revoked** ([ADR 0027](../decisions/0027-runners-connect-outward.md)) | **No.** Nothing connects; the agent only calls the board's tools | **Partly.** Cortex calls Anthropic instead, with a key |
| **Take a job and report on it** ([work](../features/fleet.md#work-on-the-machine)) | **Partly.** `/fire` starts one; no result comes back except what the agent writes on the board | **Met.** [Sessions and their events][ma-events] |
| **Start within the lease** ([ADR 0048](../decisions/0048-the-start-lease.md)) | **No.** Nothing asks Cortex just before it starts, and `/fire` can start twice | **Partly.** Cortex makes the call itself, so it can check first; what a lost answer leaves behind is unknown |
| **Hold a task, and give it up** ([held tasks](../features/fleet.md#held-tasks), [giving up](../features/fleet.md#the-old-machine-gives-up)) | **No.** A task started this way has no machine, and nothing can make the session let go | **Partly.** An interrupt only stops the work. Giving up is more ([below](#giving-up-a-task-and-counting-agents)), and ours to build |
| **Folder, checks and worktrees** ([projects](../features/fleet.md#projects-on-a-machine), [checklist](../features/fleet.md#a-projects-checklist)) | **Partly.** [A fresh VM][env] with a clone and a setup script; no checks reach the board, and unpushed work is lost if the VM is reclaimed | **Partly.** [A sandbox][ma-sandbox] with the repository mounted; the checks would be ours to write |
| **Pass agents' calls to Cortex, named by machine** ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)) | **Partly.** The agent calls Cortex directly, under its credential's name | **Partly.** The same |
| **Report status, transcript, usage and commits** ([ADR 0047](../decisions/0047-machines-are-the-source-of-truth-for-their-activity.md)) | **Partly.** [Telemetry][otel] can send tokens, cost, tool use and, if switched on, the text; the rest is what the agent reports and the pull request | **Met** for [status, events and usage][ma-events]; commits come from GitHub |
| **Stop a running task** ([stopping](../features/fleet.md#stopping-a-running-task)) | **No.** No documented way from a server; the user opens it on claude.ai | **Met.** [`user.interrupt`][ma-events] |
| **Run every operation** ([ADR 0022](../decisions/0022-every-offered-provider-runs-every-operation.md)) | **No.** No structured result, no read-only or no-tools run set by the board | **Unknown.** Tools and permissions can be set per agent; each operation would have to be proven |
| **Keep to limits** ([limits](../features/fleet.md#a-machines-note-and-its-limit)) | **No.** The limit is how many agents run at once, and Cortex can't count these reliably ([below](#giving-up-a-task-and-counting-agents)) | **Partly.** Cortex could count its own sessions by their [status][ma-ops]; the counting is ours to build |
| **Carry skills and settings** | **Partly.** [The repository's own carry over][carry], the user's `~/.claude` doesn't | **Partly.** [Repository skills load][ma-github]; [`CLAUDE.md` doesn't][ma-migration] |

### Giving up a task, and counting agents

**Giving up is more than stopping.** [Stopping a task](../features/fleet.md#stopping-a-running-task) leaves it held.
[Giving it up](../features/fleet.md#the-old-machine-gives-up) also saves what wasn't pushed, reports what was saved and what
couldn't be, and answers for that one loss by its [fence count](../features/fleet.md#the-dispatch-fence), so that a late answer can't
release a later hold. With Managed Agents:

- **Stop:** [`user.interrupt`][ma-events], then wait for the session to go `idle`. That says nothing about uncommitted work.
- **Unpushed work:** a further message could ask the agent to commit and push, but that is a request to a model, not a guarantee. Whether
  the API can read or save a sandbox's uncommitted files by itself is **unknown**. [Deleting a session][ma-ops] deletes its sandbox, so it
  must wait until the work is safe.
- **Fence and release:** nothing in the API knows of our holds. Cortex would have to keep the fence count beside the session's id, write
  the report and release the hold itself.

**The machine's limit is agents at once.** The [limit](../features/fleet.md#a-machines-note-and-its-limit) is a number the owner sets, shared by
all boards. API rate limits, `/fire`'s hourly limits and a [budget per session][ma-budgets] are other things: none stops a second agent from
starting when the last slot is taken.

- **Managed Agents:** Cortex makes every start, so it could reserve a slot first, keep it while the session is `running` or `rescheduling`, and
  free it at `idle` or `terminated`, from the [events][ma-events] or by reading the [status][ma-ops]. `idle` can also mean that the agent waits for an
  approval, so what it waits for has to be read too. After a lost answer to a start, the slot must stay taken until Cortex has
  [listed the sessions][ma-ops] and found out whether one was made. Whether a start can be repeated safely is **unknown**.
- **Cloud sessions:** the user starts one from the link without Cortex being asked, and no id comes back. `/fire` returns an id, but a lost answer can
  hide a session. Neither gives a certain end, as telemetry only falls silent. So a slot could be freed too early or never.

### Following and stopping a cloud session

This is what the first look called missing, so it was looked for hardest.

**Following: partly, by what the session sends out.**

- **Telemetry.** Claude Code in a cloud session [can export OpenTelemetry data][otel] to a collector you run. It is switched on by variables on the
  environment. Each record carries the cloud session's id, and there are counts of tokens and cost, and events for tool
  use. Prompts and replies are left out unless switched on.
- Its limits: the environment must allow the collector's address, and a [network secret isn't added][otel] to the export. A
  token for the collector would be a variable that anyone using the environment can read, or a managed setting, which needs a
  [Team or Enterprise plan][managed]. Cortex takes no such data today, so receiving it is new work.
- **The agent's own reports.** A session [knows its own id and address][link-back] from `CLAUDE_CODE_REMOTE_SESSION_ID`, so it could link
  itself, once Cortex's instructions allow that ([below](#reaching-the-board)).
- **Hooks.** A repository's own [hooks run][carry] in sessions on one repository, so a `Stop` hook could call Cortex. That is our
  reading; the docs don't show it for Anthropic's own hosts.
- All of these are pushed by the session. Silence can mean a long think, a paused computer or a dead session, and nothing can be
  asked to find out which. A card could say "active 2 minutes ago", never "working now" with certainty.

**Stopping: no documented way from a server.**

- The `/fire` token has [no read access][fire], and only starts.
- [`claude -p "…" --cloud <session>`][web-followup] queues a message to a session. It could ask an agent to stop, but it needs a
  claude.ai login and returns no reply.
- [`/schedule`][routines-cli] in the Claude Code CLI lists a scheduled task's runs and reads a run's log. It is a command for a
  signed-in user, not an API for a server.

## Reaching the code

- **Cloud session.** GitHub only for [cloning and pull requests][limits], through Claude's GitHub App or the user's `gh` token
  ([setup][github-auth]).
- **Branch and author.** In a scheduled task, pushes go to [`claude/` branches][routines-branches] unless the prompt names another, and
  commits [carry the user's GitHub name][routines]. For a session started by the link, both are **unknown**.
- **`gh pr` doesn't work there**: [the proxy refuses GraphQL][github-proxy]. The agent has built-in GitHub tools, or `gh api` over
  REST. Our prompts and skill say `gh pr create`, so they would need another line.
- **Managed Agents.** GitHub only, with [a token you supply][ma-github]; pull requests go through GitHub's MCP server.

## Reaching the board

Cortex must answer on the public internet. A claude.ai connector is called [from Anthropic's servers, on port 443][connector], so a
Cortex on one computer, a home network or a tailnet can't be reached. Anthropic's [MCP tunnels][tunnels] are for Claude
Enterprise, or a preview on request.

| Way in | Works? |
|---|---|
| **The owner's Claude connector** ([ADR 0035](../decisions/0035-any-mcp-app-connects-after-the-owners-sign-in.md)) | **Not as built.** It leaves out `link` and the review tools, since it is the owner's assistant and not a coding agent. It also offers `approve_task` and `stop_task`, which no coding agent has, and `merge_task_pr` |
| **A coding agent's credential** ([connecting an agent](../guide/hosting.md#connecting-an-agent)) in the repository's `.mcp.json` | **Yes, by the docs, once set up.** [`.mcp.json` loads][carry] in sessions on one repository, and [takes a token from a variable][mcp-env]. Anyone using that environment can [read the variable][env-vars]. It can't approve, but it has `merge_task_pr`, which merges only a task [flagged for auto-merge](../features/github-prs.md#merge_task_pr); that flag is one it can set itself, though it is told not to unasked |
| The same, with the token as a **[network secret][secrets]** | **Probably.** The token stays outside the VM and is added to requests to the listed host. That this covers MCP requests isn't said: **unknown** |
| **Managed Agents** | **Yes.** A [vault][ma-vaults] holds a bearer token for an MCP server's address |

What that credential needs, and what to watch for:

- **Cortex's address must be allowed.** An environment on [Limited access][access] reaches only package registries, GitHub and the
  addresses listed on it, and that is what a new one starts on. Connectors and the hosts of a network secret skip that list; a
  `.mcp.json` server with its token in a variable doesn't, so Cortex's address has to be added.
- **A `.mcp.json` committed to each repository**, on its default branch, as a session starts there. It also loads in Claude Code on the user's own computers, where the variable is unset
  and agents should go through the runner instead. How to keep the two apart has to be settled first.
- **The connector can come along anyway.** Claude [passes the owner's connectors into cloud sessions][mcp-connectors], and
  scheduled tasks [include them all by default][routines-connectors]. In auto mode Claude can use a connector's tool
  [without asking, even one set to "Needs approval"][connector-ask]. So an owner who has connected Cortex to Claude could hand the agent `approve_task` and
  `stop_task` too. The docs say to [turn off any connector you don't need][network], and to set a tool to "Always ask" where that is
  offered. Where the first is done for one session, and whether a session started by the link has them on, is **unknown**.
- **Cortex tells agents not to link their own session**, "even where a prompt asks you to", in `CORTEX_INSTRUCTIONS`
  (`apps/server/src/mcp/cortexTools.ts`) and in the `link` tool's description (`NO_SELF_LINK_ON_CORTEX` in `mcp/shared.ts`). A cloud session's address
  would need an exception in both.

`start_review` answers `NEEDS_RUNNER` for a task on no machine. So a cloud agent opens its pull request without a local review;
Sail's reviews of the pull request still need a machine.

## Provider or place

**A cloud session is a place, not a provider.** It is Claude Code, which the board already offers, running on
someone else's computer.

That doesn't get it past ADR 0022. The rule exists so that a user never picks something that then can't do the work, and a
place in **Runs on** makes the same promise. A cloud session couldn't run reviews, headless operations or scripts, so it can't be
listed there. A hand-off makes no such promise: like copying the prompt, it opens a session and ends there.

**Managed Agents is a provider and a place at once.** Its docs call it [a harness of its own][ma], with its own
tools and events, and [its branding rules][ma-brand] forbid calling it Claude Code. It would need its own driver, and
every operation proven on it before it is offered.

## Cost

| | Cloud session | Managed Agents |
|---|---|---|
| **Paid by** | The plan (Pro, Max, Ultra, Team, Enterprise), [shared with all other use][limits] | API key, on top of the plan |
| **Computer** | [No separate charge][web] | [$0.08 per hour while running][price] |
| **Tokens** | Within the plan's limits | API prices: Opus 5.6 [$4 in, $20 out][price] per million, Sonnet 5.6 $2 and $10 |
| **Example** | None beyond the plan | Anthropic's: [one hour on Opus 5.6, 50,000 in and 15,000 out, about $0.58][price]. A real task reads far more |

Max, Ultra and Team plans [include monthly API credits][credits] that cover Managed Agents ($100 on Max, $200 on Ultra). They must be
claimed and don't roll over. Pro has none.

## What the terms say

- **The link: clearly fine.** It is documented for this use, and the user signs in to Claude's own site.
- **`/fire`: meant for calls from a server**, but one thing is unclear. The Claude Code terms say developers
  [may not "collect, store, or intermediate Claude.ai credentials or session tokens"][legal]. Whether a token that only
  starts one scheduled task is such a credential is **unknown**. Ask Anthropic before shipping it.
- **Cortex holding a claude.ai login: no.** The same page forbids it, and that login ends after [30 days][ci].
- **Managed Agents with the user's own API key** is the route the terms name for products. The
  [consumer terms][consumer] allow automated access through an API key or where Anthropic explicitly permits it.

This is a reading of the pages, not legal advice.

## Small against full

| | Small: a hand-off | Full: a kind of machine |
|---|---|---|
| **Starts** | The user, from the task's menu | Sail or the user |
| **Uses** | The prefilled link | Managed Agents; cloud sessions can't |
| **Works with every computer off** | Yes, once started, if Cortex is hosted | Yes |
| **Board shows** | What the agent writes, the pull request and, once Cortex allows it, the session's address. Tokens and activity only if we build a telemetry receiver | Status, transcript, usage, stop |
| **We touch** | The hand-off menu, one prompt, what Cortex tells agents about linking, a credential, each repository's `.mcp.json`, the guide | Connection, holds, leases, folders, checklist, session reading, usage, stop, a new provider's driver, every operation |
| **Main risk** | The agent dies quietly and the card stays In Progress; or it holds the owner's approve tool through the connector | Large, on a beta API, with a second bill |

## Recommendation

**Small, by the prefilled link.** It costs little, stores no secret of Claude's, stays inside the terms, and is honest about
what the board can't see. Leave `/fire` out at first: it saves one press of Enter, and brings an experimental API, a token
per project, starts that can double and an open question in the terms.

Before building even that, try it once by hand, on a test Cortex and a test repository that hold nothing real: open a filled-in link
and see whether the agent reaches that Cortex, which of the board's tools it has, and whether it links its pull request and moves the
task. That settles most of the unknowns below. Real work comes only after that, with the credential of follow-up 2.

### Follow-up tasks it would need

Not logged on the board; which of them to do is the owner's choice.

1. **Try one by hand, apart from anything real.** The session can read its token, can flag a task for auto-merge itself, and may get the owner's
   connectors, so leaving a task unflagged is not enough.
   - **Set apart:** a separate test Cortex on a public address with made-up tasks, a test repository with the `.mcp.json` on its default
     branch, and a Claude environment used for nothing else that allows only what the test needs, the test Cortex's address included.
   - **Keep the real connector out first:** before starting, [disconnect Claude](../guide/connect-an-app.md#disconnect-it) from the real
     Cortex, which refuses its next call whatever the session was given. Turn off Claude's other connectors too. Then connect Claude
     to the test Cortex alone, to see whether connectors come along.
   - **Make the credential last**, on the test Cortex: it [stops working if unused for 10 minutes](../guide/hosting.md#connecting-an-agent), and once used
     it works until it is disconnected.
   - **Try** the token as a variable, then as a network secret. Note the branch name, the commit's author, whether the connector's
     tools show up, and where to turn them off.
   - **Clean up:** disconnect the credential and the connector on the test Cortex, and delete the environment and the test Cortex.
   - **Stop there** if the connector's tools come along and can't be kept out: no real task until they can.
2. **A credential fit for a cloud agent**: a coding agent's tools without merge or the auto-merge flag, and longer than 10 minutes to first use. With it, a
   guide page for the environment, the `.mcp.json` (and what it does on the user's own computers) and keeping the owner's connector out.
3. **A cloud variant of the hand-off prompt**: the repository and branches by name, `gh api` instead of `gh pr`, push early, and
   link the session by its address. With it, the exception for that address in `CORTEX_INSTRUCTIONS` and `NO_SELF_LINK_ON_CORTEX`.
4. **"Open in Claude's cloud…" in the hand-off menu**, shown only for a GitHub repository and a Cortex on a public address.
   Pressing it counts as the owner's start for [approval](../features/cortex.md#approval), and must keep Sail from
   starting the same task.
5. **What the card says** about a task that no machine holds but a cloud session works on, including a hint when it has been quiet for long.
6. **Later, if the hand-off gets used: receive a session's telemetry** in Cortex, for its tokens, cost and last activity.

### What would change the answer

- **A documented way to stop a cloud session from a server**, with a login meant for servers. With telemetry for following, full on the
  plan's usage is then worth another look, though ADR 0022 still asks for every operation.
- **Wanting Sail to work with no computer at all, at API prices.** Then try Managed Agents: one operation, on plan credits, measured for cost
  before any design.

## Unknown

- How many cloud sessions or Managed Agents sessions may run at once. The docs mention a limit for scheduled tasks but no number.
- Whether network secrets are added to MCP requests.
- Whether a repository's `Stop` hook may call an outside host from Anthropic's own environments, beyond the host being allowed.
- What share of the plan's limits one cloud session took, read from outside. Telemetry gives tokens and cost only.
- The branch prefix and the commits' author in a session started by the link.
- Whether the owner's connectors are on in a session started by the link, and where to turn one off for that session.
- Whether a product may store users' `/fire` tokens.
- What a real task of ours costs on Managed Agents.
- Whether Managed Agents can save a sandbox's uncommitted files without the agent, or repeat a start safely.

## Sources

All read on 2026-12-27.

- Claude Code: [quickstart for the web][prefill], [on the web][web], [cloud environments][env], [scheduled tasks][routines],
  [MCP][mcp-env], [permission modes][connector-ask], [monitoring][otel], [managed settings][managed], [running without a terminal][headless], [self-hosted environments][self-hosted] and [testing them][ci], [GitHub Actions][actions],
  [legal and compliance][legal]
- Claude Platform: [starting a scheduled task by API][fire], Managed Agents ([overview][ma], [events][ma-events], [session operations][ma-ops],
  [sandboxes][ma-sandbox], [GitHub][ma-github], [vaults][ma-vaults], [budgets][ma-budgets], [migration][ma-migration],
  [reference][ma-ref]), [pricing][price], [API credits for subscribers][credits], [MCP tunnels][tunnels]
- Anthropic: [consumer terms][consumer] (in effect since 2025-10-08), [custom connectors][connector]

[prefill]: https://code.claude.com/docs/en/web-quickstart#pre-fill-sessions
[web]: https://code.claude.com/docs/en/claude-code-on-the-web
[headless]: https://code.claude.com/docs/en/headless
[otel]: https://code.claude.com/docs/en/monitoring-usage#telemetry-from-cloud-sessions-and-claude-tag
[managed]: https://code.claude.com/docs/en/server-managed-settings
[access]: https://code.claude.com/docs/en/cloud-environments#access-levels
[mcp-connectors]: https://code.claude.com/docs/en/mcp#how-connectors-reach-claude-code
[connector-ask]: https://code.claude.com/docs/en/permission-modes#have-claude-ask-before-using-a-connector-tool
[start-task]: https://code.claude.com/docs/en/web-quickstart#start-a-task
[network]: https://code.claude.com/docs/en/cloud-environments#network-access
[web-followup]: https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli
[github-auth]: https://code.claude.com/docs/en/claude-code-on-the-web#github-authentication-options
[limits]: https://code.claude.com/docs/en/claude-code-on-the-web#limitations
[env]: https://code.claude.com/docs/en/cloud-environments
[carry]: https://code.claude.com/docs/en/cloud-environments#what-carries-over-from-your-setup
[env-vars]: https://code.claude.com/docs/en/cloud-environments#set-environment-variables
[secrets]: https://code.claude.com/docs/en/cloud-environments#add-network-secrets
[github-proxy]: https://code.claude.com/docs/en/cloud-environments#github-proxy
[link-back]: https://code.claude.com/docs/en/cloud-environments#link-output-back-to-the-session
[routines]: https://code.claude.com/docs/en/routines
[routines-usage]: https://code.claude.com/docs/en/routines#usage-and-limits
[routines-cli]: https://code.claude.com/docs/en/routines#manage-scheduled-tasks-from-the-cli
[routines-branches]: https://code.claude.com/docs/en/routines#repositories-and-branch-permissions
[routines-connectors]: https://code.claude.com/docs/en/routines#connectors
[mcp-env]: https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcp-json
[self-hosted]: https://code.claude.com/docs/en/self-hosted-environments
[ci]: https://code.claude.com/docs/en/self-hosted-environments-testing#authenticate-from-ci
[actions]: https://code.claude.com/docs/en/github-actions
[legal]: https://code.claude.com/docs/en/legal-and-compliance
[fire]: https://platform.claude.com/docs/en/api/claude-code/routines-fire
[ma]: https://platform.claude.com/docs/en/managed-agents/overview
[ma-events]: https://platform.claude.com/docs/en/managed-agents/events-and-streaming
[ma-sandbox]: https://platform.claude.com/docs/en/managed-agents/cloud-sandboxes-reference
[ma-github]: https://platform.claude.com/docs/en/managed-agents/github
[ma-vaults]: https://platform.claude.com/docs/en/managed-agents/vaults
[ma-ops]: https://platform.claude.com/docs/en/managed-agents/session-operations
[ma-budgets]: https://platform.claude.com/docs/en/managed-agents/budgets
[ma-migration]: https://platform.claude.com/docs/en/managed-agents/migration
[ma-ref]: https://platform.claude.com/docs/en/managed-agents/reference
[ma-brand]: https://platform.claude.com/docs/en/managed-agents/reference#branding-guidelines
[price]: https://platform.claude.com/docs/en/about-claude/pricing#claude-managed-agents-pricing
[credits]: https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers
[tunnels]: https://platform.claude.com/docs/en/agents-and-tools/mcp-tunnels/overview
[consumer]: https://www.anthropic.com/legal/consumer-terms
[connector]: https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
