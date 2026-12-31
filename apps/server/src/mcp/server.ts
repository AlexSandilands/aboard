import type { Hono } from "hono";
import {
  ACTOR_HEADER,
  BRAND,
  PICK_STEP,
  SELF_LINK_RULES,
  SELF_LINK_SUBAGENT,
  SELF_LINK_WHEN,
  sessionLinkLine,
  t3ThreadLinkLine,
  CLOUD_MCP_NAME,
} from "@repo/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { AppContext } from "../app.ts";
import { boardMcpUrl, isForRun } from "../config.ts";
import type { CallTool } from "../fleet/cortex/sync.ts";
import { asInternal } from "../http/publicGuard.ts";
import { PASS_ON_YES_INSTRUCTIONS, PASS_THROUGH_INSTRUCTIONS, guardRunnerTools } from "./runnerTools.ts";
import {
  boardNames,
  guardArchivedBoard,
  reachesSeveralBoards,
  routeCall,
  severalBoardsInstructions,
  withBoards,
} from "./boardRouting.ts";
import { severalBoards } from "../fleet/runner/agentBoards.ts";
import { CORTEX_INSTRUCTIONS } from "./cortexTools.ts";
import { currentRequester } from "../services/requester.ts";
import {
  CONNECTOR_INSTRUCTIONS,
  appActor,
  connectorBoardsInstructions,
  offerConnectorTools,
} from "./connectorTools.ts";
import { isConnector, toolReply, type PassedOnCall, type ToolContext } from "./shared.ts";
import { registerSailTools } from "./tools/sail.ts";
import { registerReadTools } from "./tools/read.ts";
import { registerTaskTools } from "./tools/tasks.ts";
import { registerMachineTools } from "./tools/machines.ts";
import { registerPlanTools } from "./tools/plans.ts";
import { registerCommandTools } from "./commandTools.ts";
import { registerLinkTools } from "./tools/links.ts";
import { registerMergeTools } from "./tools/merge.ts";
import { registerReviewTools } from "./tools/reviews.ts";
import { registerApprovalTools } from "./tools/approvals.ts";
import { registerStopTools } from "./tools/stop.ts";
import { registerAutomationTools } from "./tools/automations.ts";
import { registerThreadTools } from "./tools/threads.ts";
import { registerSocialTools } from "./tools/social.ts";
import { registerSuggestionTools } from "./tools/suggestions.ts";
import { registerTranscriptTools } from "./tools/transcripts.ts";

/**
 * How an agent names its project, first thing it reads: a runner turns its folder into Cortex's project (runnerTools.ts),
 * while Cortex itself reads no folders (cortexTools.ts says the rest).
 */
const PROJECT_BY_FOLDER =
  "Identify the project by passing workspacePath (your cwd; a path inside a git worktree finds its main repo's project).";
const PROJECT_BY_REPOSITORY =
  'Identify the project by passing repository, the address of its git remote (git remote get-url origin, or "github.com/owner/repo"), wherever a tool says workspacePath: this server reads no folders, so a workspacePath alone is refused.';

/** Linking one's own session or thread, which only a runner can do: it knows which session on its machine is calling. */
const linkInstructions = `
- ${SELF_LINK_WHEN} Linking again is harmless, even when someone else's thread or session is already linked. ${t3ThreadLinkLine("to the task")} When creating a task you will work on, the same id goes in links. ${sessionLinkLine({ label: "<what this session does>", also: true })} ${SELF_LINK_RULES}
- The user can reopen a linked session in a terminal from the board, and see whether it is running. Give it a short label saying what this session does, such as "Implementing #107", "Planning #107" or, for an epic you orchestrate, "Orchestrating #107": it is the name the board shows (link again with a new label when the work changes). ${SELF_LINK_SUBAGENT}`;

/**
 * The instructions every agent but the owner's assistant reads. `throughRunner`: the agent calls its machine's runner,
 * which can read a screenshot's path and link the caller's session; Cortex itself can do neither, so an agent calling it
 * directly is told what to do instead rather than told one thing and then the opposite (cortexTools.ts).
 */
const instructionsFor = (
  identify: string,
  throughRunner: boolean,
) => `${BRAND.name} is the user's kanban board for tracking work across projects. Columns: Backlog -> Planned -> In Progress -> Review -> Done, one swimlane per project. ${identify} A result that starts with "Created a NEW project" made a lane for it: if the task belongs to a project the board already has, move it with update_task(moveToProjectId). Work that belongs to no code project (a document to update, something to review) goes in the General project: pass general: true to add_to_backlog or create_task instead of naming a project. Never use it for work in a repo.
- Orient with board_overview or list_tasks; ALWAYS call get_task before resuming an existing task. To look back over a period (what finished, failed or stalled), call board_logbook(since: "7d").
- A board the user moved to another server stays behind read-only: every change to it is refused with the address it moved to. Carry on there (the user connects you to it), never on the old copy.
- A link to the board names a task in its task parameter, by number or uuid: for <board>/?task=351, call get_task("351") instead of opening the link.
- Fix small things as you go: a small or related problem you find while writing a task's code (the same bug elsewhere, a broken test, a wrong doc) you fix now, without asking, unless the plan gives a reason to leave it, and mention in a plan step's notes and the pull request. add_to_backlog only what is large, risky (a migration, security, what Sail may do by itself) or about something else, once list_tasks shows no task covers it (else add_note there), and ideas, tickets and what the user asks to log.
- A task can't leave Backlog without a plan: set_plan (phases of 3-8 concrete, verifiable steps) before moving it to planned/in_progress. create_task makes a planned task in one call. When planning, also pass suggestedModel: the tier (light, standard or deep) the implementing session needs, judged by complexity and risk. If the result says the task has no labels, suggest 1-3 to the user (prefer labels already in use) and apply them with update_task once they agree.
- Showing the user a draft plan: print it in full as its own message first, and only then ask your questions (a question dialog is never where the plan lives). Once it is saved, end the turn restating what was saved: some apps collapse everything but a turn's last message.
- To plan several of a project's tasks with the user in one session, follow the prompt get_handoff_prompt(tasks: ["#3", "#4"]) returns; the user copies the same prompt from a lane's Plan tasks. A quick plan (planDepth: "quick", or a prompt that says so) is the exception to showing drafts and asking: the agent decides by itself, saves the plan and says what it decided, and stops to ask (with request_attention) only what is really the user's to decide.
- Sail, the automation built into the board, can start flagged Planned tasks by itself. When a planning result says the Sail flag isn't set, ask the user whether to flag the task, then apply their answer with update_task(sail: "on" | "off"); never set it unasked. The flag approves nothing: flagged tasks that say "Approval: needed" wait in one list at the top of Needs attention on the board, where the user says yes to all of them with one click, so flag the ones they named and tell them to look there (or, only if you are offered approve_task, record the yes they gave you in this conversation). You can only flag tasks: Sail's own settings are the user's alone, and no tool changes them. When a Sail run on a task failed or was cut short (a board restart, say), retry_sail_run(task) lets it try again once the cause is gone; don't push an empty commit to re-trigger it. An automation that keeps failing pauses itself in the project: get_task, board_overview and epic_overview say so, with why and when it lifts. Only the user can resume it, so tell them, and don't retry meanwhile.
- Custom automations: when the user asks for an automation of their own ("every morning, ...", "when a PR merges, ..."), draft_automation saves it switched off and returns a link to its page. It runs nothing until the user says yes to it there or to their connector, so give them the link and never say it is set up. To change one of their custom automations, pass replaces (its id or name) with the whole new version: the change waits beside it until the user applies it from a before/after diff, and it keeps its id, switches and run history. get_automation reads them; they run on the user's machines. If the ${BRAND.id}-automations skill is installed, read it before drafting: it covers triggers, inputs, tool slots, the script contract and testing.
- Priority tasks show in a lane above every project, and Sail starts them first. Set it with update_task(priority: true | false), or priority on create_task / add_to_backlog, only when the user has asked for it.
- Machines: the user can connect other machines, and a task can be set to run on one of them, or follow its project's default. list_machines shows each one and whether it is online and ready. Set it with machine on create_task / add_to_backlog / update_task only when the user has named the machine; never pick one yourself.
- Target branch: where a task's work starts and its PR goes. The first that is set wins: the task's own (targetBranch on create_task / add_to_backlog / update_task), its epic's branch, its project's default (only the user sets it), else the repository's default branch. get_task's Delivery or Target line names the branch: start from it, open your PR against it and compare with it in review. Set targetBranch while planning when the user names a branch or the work belongs on one that exists, instead of writing it in the plan; the board refuses one that isn't on GitHub or that is another open task's own (block on that task instead). Once a task has started only the user changes where its work goes, its epic and the epic's delivery included.
- merge_task_pr merges a task's PR into its target branch, only for a task that never checks with the user (below). The board refuses, with the reason, until the PR is reviewed, green and mergeable, and while another agent or a Sail run is still at work on it (pass self with every id you linked yourself by, session and T3 thread, so your own turn isn't counted); fix what it names or wait, and never merge with gh or git instead. Where the user has switched on Sail's Merge ready PRs, Sail merges those tasks by itself once they're ready, one at a time (into the default branch only with its Into main on too), so you needn't call it; get_task says why it isn't merging one yet.
- Check with the user: update_task(checkWithUser), also on create_task / add_to_backlog, says when a task stops for them: "never" (its PR may merge without them), "before_merge" (the default: they merge it) or "mockup_first" (they pick a version of a mockup before it is built). Set it only when the user has said so; get_task shows it, and says when nobody has chosen, which is worth asking while you plan. For "never", plan no step that waits for them. For "mockup_first", give the plan a Mockup phase whose last step is "${PICK_STEP}" and only outline the build in the plan context. Working on one, stop at that step: mark it blocked with a note, request_attention with the mockup's full address in the message (the board puts it in the task's links, and refuses the request while no mockup is there), and leave the task in In Progress, as a mockup gets no move to review, no review round and no PR. Once they pick, in the same session: clear the request, mark the step done, save what was decided in the plan context, add the build steps (with a Screen capture step for UI work), build on a clean branch without the mockup's files, and move to review once, with the code.
- set_plan REPLACES the whole plan: steps you don't pass back with their id are deleted with their status and notes. Use it to write or deliberately rewrite a plan. To change an existing plan, use update_plan (several changes at once: notes, moves, phase renames, statuses that really changed together), update_step (one step) or add_steps (append).
- Keep steps current with update_step (in_progress when you start, done when finished): update each step the moment it changes, one call per step, and never save the updates for the end of a phase. If steps can only be verified together, still mark each in_progress as you start it and done once it is written, with testing as its own step. Results point out when no step is in progress or the plan has gone stale. Before asking the user a question and waiting for the answer, mark the current step blocked with a note saying what you need; set it back to in_progress once answered. move_task to review when the work is done (with auto-review on, finish the review loop first, then always open the PR, or push to the one already linked), link PRs when opened; done when merged/verified.
- A task that changes what the user sees (components, styles, layout, the ui label) needs a Screen capture step in its plan; add_steps one if it has none (then update_plan it ahead of any review or PR step). Open the changed surface in a real browser in each state you introduced (menus open, warnings showing, narrow phone width where relevant), save the screenshots as JPEG or WebP (each under 5 MB), look at every one and fix what's wrong, then ${throughRunner ? 'attach them with update_step(step, status: "done", images: [absolute paths], captions: [what each shows]) before moving the task to review. The reviewer checks them.' : "put them in the PR's description (this server can't read your files) and mark the step done."}
- Link the task's ticket at creation: pass its key in links (create_task/add_to_backlog) or call link. Keys in the title may be linked automatically; if a link is wrong (a key that is no ticket), take it off with unlink. Task results list any "Missing links"; act on them.
- Local review: when move_task to review says a review round is open, run the loop it describes (a fresh reviewer subagent per round, on the model the instructions name if they do, submit_review, resolve_finding; the board opens the next round when you resolve the last blocking/major finding, and start_review hands you its brief) before opening the PR, never earlier: a PR opened before the loop ends is reviewed on GitHub too. When the loop ends (a clean round, or the round limit) always open the PR and link it, listing any findings still open in its description, unless the user asked you not to; if the task already has a PR, push to it instead.
- Epics group the tasks of a large feature in one project: create_epic (optionally with existing tasks), then pass epic: "#N" to create_task/add_to_backlog, or update_task(epic) to move a task in or out. An epic has no plan and no column of its own; its status follows its tasks, so plan, move and review the tasks. An epic that won't be finished (or was delivered or duplicated elsewhere) can be closed with close_task, which closes its open tasks as wont_do; ask the user first. epic_overview (or get_task on the epic) shows how each task is getting on. To start an epic's tasks, use start_task_thread(task) for the tasks epic_overview says it can start: it starts a T3 Code thread, or a CLI session with via: "session", on the machine the task runs on, once the user has let agents start threads and only from a machine they trust, for a thread on that machine (message_task_thread talks to a T3 thread), else give each subagent get_handoff_prompt(task, subagent: true), or give the user get_handoff_prompt(task) to paste; a subagent stops at an open review round and reports back, and the orchestrator runs the loop with start_review.
- An epic is delivered through pull requests to main (the default: each task's PR goes to the project's target branch, the default branch unless the user set another, and the user merges it) or an integration branch (its tasks start from epic/<number>-<slug>, or from an existing branch the user names, passed as deliveryBranch, and open their PRs against it, Sail merges each one there once it is reviewed and green, and the user merges the epic's one PR into the default branch; the epic stays in Review after its tasks are done until that branch has merged, which the board sees from the epic's PR linked on it, or from move_task(epic, done) once the user says it merged). When a result says "Epic delivery not chosen", ask the user which they want and set it with update_task(epic, delivery) only once they've answered; never choose unasked. In an integration epic, branch from its branch and open your PR against it, as get_task's Delivery line says, and don't merge it yourself. Either way a task with a target of its own goes there instead, as its Target line says. Sail merges anywhere else only what never checks with the user.
- Tasks can block each other, across projects: pass blockedBy on create_task/add_to_backlog, or addBlockedBy / removeBlockedBy on update_task. A task is blocked while any blocker isn't Done (get_task lists "Blocked by" and "Blocks", list_tasks and epic_overview show "blocked by #N"). Don't start a blocked task: tell the user what it waits on, or work a blocker. Cycles are refused.
- Suggested changes: when you have evidence that one of the prompts or skills the board runs agents with (the review and planning skills, the skills Sail's automations are set to use, custom automations' prompts) misleads agents or wastes their time, list_editable_prompts, read it with get_editable_prompt and propose a rewrite with suggest_change, passing its hash and your evidence. The user accepts or rejects it in Settings; never edit those files yourself.
- Already delivered by another task, a duplicate, or no longer wanted? close_task (no plan needed) instead of archiving.
- Manual tasks (marked "manual" in results) are to-dos for a person, not code: they need no plan, and agents and Sail leave them alone, so never work on one, hand it off or link a session or thread to it. When your work waits on something only a person can do (an access request, a sign-off), add it with manual: true on add_to_backlog or create_task and pass it as blockedBy on your task.
- request_attention(task, message) flags a task for the user (Needs attention plus a notification) when you can't go on without them or they should look at something: you are blocked, unsure, found a problem, or have work ready to review. Say exactly what to look at. It interrupts them, so don't use it for progress (add_note) or when nothing is for them to act on; clear: true removes it once resolved.
- When no tool here does what the user asks of the board or its server (a backup, the boards themselves, pausing Sail, the server's version or log), the command line may: where \`${BRAND.id}\` is installed, \`${BRAND.id} help <words>\` in your shell finds the command. Some wait for the user's yes on the board: tell them to look at the top of Needs attention, and never look for a way round it.
- End each session with add_note: a handover of what's done, what's left and the next action.${throughRunner ? linkInstructions : ""}`;

/** Generic HTTP client user agents that say nothing about which agent is calling. */
const GENERIC_AGENTS =
  /^(node|undici|node-fetch|axios|python|python-httpx|aiohttp|go-http-client|reqwest|curl|mozilla|okhttp)$/i;

/**
 * Stateless mode has no session, so the initialize request's clientInfo is not available on later
 * tool calls. Fall back to the first User-Agent product token when it names a real client.
 */
function actorFromUserAgent(userAgent: string | null): string | undefined {
  const product = userAgent?.trim().split(/[\s/]/)[0];
  if (!product || GENERIC_AGENTS.test(product)) return undefined;
  return product.slice(0, 64);
}

/**
 * Whether a runner offers approve_task to the agent that sent `request` (ADR 0056): the switch as Cortex last sent it to
 * any of the stores, since the switch is the machine's and its tools are listed once for every board. Not to a run started
 * without a thread, which nobody talks to.
 */
function offersApproveTask(ctx: AppContext, request: Request): boolean {
  if (isForRun(request.url)) return false;
  const stores = ctx.runner?.stores().map((store) => store.services) ?? [ctx.services];
  return stores.some(({ workingCopies }) => workingCopies.passesOnYes());
}

function createMcpServer(ctx: AppContext, request: Request): McpServer {
  const runner = ctx.config.role === "runner";
  const cortex = !runner;
  // A runner passes every call on to its Cortex, and refuses them all until it has one (guardRunnerTools).
  const forMachine = machineCalls.get(request);
  const approves = runner ? offersApproveTask(ctx, request) : forMachine?.offersApproval === true;
  const extra = runner
    ? `${PASS_THROUGH_INSTRUCTIONS}${approves ? PASS_ON_YES_INSTRUCTIONS : ""}`
    : CORTEX_INSTRUCTIONS;
  const boards = reachesSeveralBoards(ctx, request);
  // On a runner, what the server it works for said of its boards.
  const onMachine = runner ? severalBoards.of(request) : null;
  const boardsText = boards
    ? severalBoardsInstructions(boardNames(ctx.server!.boards))
    : onMachine?.names
      ? severalBoardsInstructions(onMachine.names, { onMachine: true })
      : "";
  // The assistant the owner talks to is told only what it can do (ADR 0035).
  const connector = cortex && isConnector();
  const instructions = connector
    ? `${CONNECTOR_INSTRUCTIONS}${boards ? connectorBoardsInstructions(ctx) : ""}`
    : `${instructionsFor(runner ? PROJECT_BY_FOLDER : PROJECT_BY_REPOSITORY, runner)}${extra}${boardsText}`;
  // What the server calls itself, a runner too: agents register either as `cortex`, and apps show their own name for it.
  const server = new McpServer({ name: CLOUD_MCP_NAME, version: "0.1.0" }, { instructions });
  const fallbackActor = actorFromUserAgent(request.headers.get("user-agent"));
  // A caller that sends the actor header is pinned to it, whatever `actor` argument its agent passes (apart from
  // `submit_review`, which keeps its own): Sail's runs use it so what a run writes can be told from the rest.
  // The app the owner talks to is named by its credential, whatever it says in a call or a header: its name is what the
  // owner saw on the confirm page and sees on the Sign-in & devices page, so the Logbook says which app did what (ADR 0035).
  const appName = connector ? currentRequester()?.name : undefined;
  const pinnedActor =
    (appName ? appActor(appName) : undefined) || request.headers.get(ACTOR_HEADER)?.trim().slice(0, 64) || undefined;
  const tc: ToolContext = {
    ctx,
    services: ctx.services,
    ...(forMachine ? { forMachine: forMachine.name, passedOn: forMachine } : {}),
    ...(approves ? { approves } : {}),
    actor: (explicit) =>
      pinnedActor || explicit?.trim() || server.server.getClientVersion()?.name || fallbackActor || "agent",
    client: () => server.server.getClientVersion()?.name || fallbackActor,
  };
  if (boards) withBoards(server, ctx, request);
  guardArchivedBoard(server, ctx);
  // Before the tools: each is wrapped as it is registered.
  if (runner) guardRunnerTools(server, tc, onMachine);
  // Last, so a tool the assistant the owner talks to isn't offered is never registered (ADR 0035).
  if (connector) offerConnectorTools(server);
  registerBoardTools(server, tc, connector ? "apps" : "agents");
  return server;
}

/**
 * Registers every tool of the board's own MCP server on `server`. A run's board slice (runTools.ts) registers the same
 * ones through a filter, so a run's tool reads and behaves as on `/mcp`.
 */
export function registerBoardTools(server: McpServer, tc: ToolContext, audience: "agents" | "apps" = "agents"): void {
  registerReadTools(server, tc);
  registerTaskTools(server, tc);
  registerMachineTools(server, tc);
  registerPlanTools(server, tc);
  registerCommandTools(server, tc, audience);
  registerLinkTools(server, tc);
  registerMergeTools(server, tc);
  registerReviewTools(server, tc);
  registerThreadTools(server, tc);
  registerSailTools(server, tc);
  registerApprovalTools(server, tc);
  registerStopTools(server, tc);
  registerAutomationTools(server, tc);
  // Only while the user has it on, so it costs nothing otherwise and nothing else points agents to it.
  if (tc.services.settings.get().socialNetwork) registerSocialTools(server, tc);
  registerSuggestionTools(server, tc);
  registerTranscriptTools(server, tc);
}

const methodNotAllowed = () =>
  new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. This MCP server is stateless; use POST." },
      id: null,
    }),
    { status: 405, headers: { "content-type": "application/json", allow: "POST" } },
  );

/**
 * Requests made for a machine's agent (createMachineToolCaller), by the machine's name: replies are worded for it. With
 * the call as it came from the runner, which passes every call on.
 */
const machineCalls = new WeakMap<Request, PassedOnCall & { offersApproval?: boolean }>();

/**
 * Runs a tool for a machine's agent. A runner (ADR 0042) passes every call on, which runs as any call from that
 * machine's credential: every tool, as `<agent> on <machine>`, its approvals the machine's.
 */
export function createMachineToolCaller(app: Hono, ctx: AppContext): CallTool {
  return async ({ name, arguments: args, actor, files, tmux, origins, client, offersApproval }, machineId) => {
    const record = ctx.services.fleet.list().find((m) => m.id === machineId);
    if (!record) return { text: "CONFLICT: This board doesn't have that machine any more", isError: true };
    const who = `${actor?.trim() || "agent"} on ${record.name}`.slice(0, 64);
    const request = new Request(boardMcpUrl(ctx.config), {
      method: "POST",
      headers: {
        host: `127.0.0.1:${ctx.config.port}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(ctx.config.token ? { authorization: `Bearer ${ctx.config.token}` } : {}),
        [ACTOR_HEADER]: who,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    // Named for the Board line of get_task.
    const machine = ctx.services.fleet.get(machineId);
    const passedOn: PassedOnCall & { offersApproval?: boolean } = {
      machineId,
      instanceId: record.instanceId,
      name: record.name,
      files: (files ?? []).map((file) => ({ ...file, bytes: new Uint8Array(Buffer.from(file.data, "base64")) })),
      ...(tmux ? { tmux } : {}),
      ...(origins ? { origins } : {}),
      ...(client ? { client } : {}),
      ...(offersApproval ? { offersApproval, mayApprove: ctx.services.machineTrust.passesOnYes(machine) } : {}),
    };
    machineCalls.set(request, passedOn);
    // As far trusted as the machine's credential is now (ADR 0046): never by its name.
    const requester = ctx.services.machineTrust.requester(machine);
    const res = await app.request(asInternal(request, requester));
    return toolReply(res);
  };
}

/**
 * Mounts the MCP endpoint at /mcp: streamable HTTP in stateless mode, a fresh server and
 * transport per request (the SDK's documented stateless pattern). JSON responses rather than
 * SSE, since no tool streams progress.
 */
export function registerMcp(app: Hono, ctx: AppContext): void {
  app.post("/mcp", async (c) => {
    // On an address without a board, a call about another board's task is that board's.
    const elsewhere = await routeCall(ctx, c.req.raw, c.env);
    if (elsewhere) return elsewhere;
    const server = createMcpServer(ctx, c.req.raw);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
}
