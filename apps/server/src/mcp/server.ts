import type { Hono } from "hono";
import {
  ACTOR_HEADER,
  BRAND,
  SELF_LINK_RULES,
  SELF_LINK_SUBAGENT,
  SELF_LINK_WHEN,
  sessionLinkLine,
  t3ThreadLinkLine,
  boardMcpName,
  CLOUD_MCP_NAME,
  LOCAL_MCP_NAME,
} from "@repo/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { AppContext } from "../app.ts";
import { boardMcpUrl } from "../config.ts";
import type { CallTool } from "../integrations/fleet/sync.ts";
import { asInternal } from "../http/publicGuard.ts";
import { machineRequester } from "../services/holds.ts";
import {
  HOSTED_RUNNER_INSTRUCTIONS,
  PASS_THROUGH_INSTRUCTIONS,
  RUNNER_INSTRUCTIONS,
  RUNNER_READ_TOOLS,
  SENT_TASK_TOOLS,
  guardRunnerTools,
  refuseSentTaskCall,
} from "./runnerTools.ts";
import { boardsInstructions, guardArchivedBoard, reachesSeveralBoards, routeCall, withBoards } from "./boardRouting.ts";
import { CORTEX_INSTRUCTIONS, guardCortexTools } from "./cortexTools.ts";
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

const INSTRUCTIONS = `${BRAND.name} is the user's local kanban board for tracking work across projects. Columns: Backlog -> Planned -> In Progress -> Review -> Done, one swimlane per project. Identify the project by passing workspacePath (your cwd; a path inside a git worktree finds its main repo's project). A result that starts with "Created a NEW project" made a lane for that path: if the task belongs to a project the board already has, move it with update_task(moveToProjectId). Work that belongs to no code project (a document to update, something to review) goes in the General project: pass general: true to add_to_backlog or create_task instead of workspacePath. Never use it for work in a repo.
- Orient with board_overview or list_tasks; ALWAYS call get_task before resuming an existing task. To look back over a period (what finished, failed or stalled), call board_logbook(since: "7d").
- A board the user moved to another server stays behind read-only: every change to it is refused with the address it moved to. Carry on there (the user connects you to it), never on the old copy.
- A link to the board names a task in its task parameter, by number or uuid: for <board>/?task=351, call get_task("351") instead of opening the link.
- You may have two board servers: the boards on the user's computer (registered as ${LOCAL_MCP_NAME}, or ${BRAND.id} in older setups) and their boards in the cloud (${CLOUD_MCP_NAME}). Each task is on one of them, and get_task's Board line says which: call a task's tools on the server it came from, as a number on one names nothing on the other.
- The backlog is cheap: add_to_backlog mid-task for anything worth doing later (an idea, a follow-up, a ticket), then carry on.
- A task can't leave Backlog without a plan: set_plan (phases of 3-8 concrete, verifiable steps) before moving it to planned/in_progress. create_task makes a planned task in one call. When planning, also pass suggestedModel: the tier (light, standard or deep) the implementing session needs, judged by complexity and risk. If the result says the task has no labels, suggest 1-3 to the user (prefer labels already in use) and apply them with update_task once they agree.
- Showing the user a draft plan: print it in full as its own message first, and only then ask your questions (a question dialog is never where the plan lives). Once it is saved, end the turn restating what was saved: some apps collapse everything but a turn's last message.
- To plan several of a project's tasks with the user in one session, follow the prompt get_handoff_prompt(tasks: ["#3", "#4"]) returns; the board starts such sessions from a lane's Plan tasks.
- Sail, the automation built into the board, can start flagged Planned tasks by itself. When a planning result says the Sail flag isn't set, ask the user whether to flag the task, then apply their answer with update_task(sail: "on" | "off"); never set it unasked. You can only flag tasks: Sail's own settings are the user's alone, and no tool changes them. When a Sail run on a task failed or was cut short (a board restart, say), retry_sail_run(task) lets it try again once the cause is gone; don't push an empty commit to re-trigger it.
- Custom automations: when the user asks for an automation of their own ("every morning, ...", "when a PR merges, ..."), draft_automation writes it as a draft and returns a link to its import page. Nothing is saved until the user reviews and imports it there; it then comes in in Preview (it records what it would do, though a check script runs for real) until they turn it on, so give them the link and never say it is set up. To change one of their custom automations, pass replaces (its id or name) with the whole new version: the user applies it from a before/after diff, and it keeps its id, switches and run history. If the ${BRAND.id}-automations skill is installed, read it before drafting: it covers triggers, variables, inputs, tool slots, the script contract and testing.
- Priority tasks show in a lane above every project, and Sail starts them first. Set it with update_task(priority: true | false), or priority on create_task / add_to_backlog, only when the user has asked for it.
- Machines: the user can connect other machines, and a task can be set to run on one of them, or follow its project's default. list_machines shows each one and whether it is online and ready. Set it with machine on create_task / add_to_backlog / update_task only when the user has named the machine; never pick one yourself.
- merge_task_pr merges a task's PR into the default branch, only for a task flagged with update_task(autoMerge: "on"), which you set only when the user says so. The board refuses, with the reason, until the PR is reviewed, green and mergeable, and while another agent, a Sail run or a machine the task was taken back from is still at work on it (pass self with every id you linked yourself by, session and T3 thread, so your own turn isn't counted); fix what it names or wait, and never merge with gh or git instead. Where the user has switched on Sail's Merge ready PRs with Into main, Sail merges flagged tasks by itself once they're ready, one at a time, so you needn't call it.
- set_plan REPLACES the whole plan: steps you don't pass back with their id are deleted with their status and notes. Use it to write or deliberately rewrite a plan. To change an existing plan, use update_plan (several changes at once: notes, moves, phase renames, statuses that really changed together), update_step (one step) or add_steps (append).
- Keep steps current with update_step (in_progress when you start, done when finished): update each step the moment it changes, one call per step, and never save the updates for the end of a phase. If steps can only be verified together, still mark each in_progress as you start it and done once it is written, with testing as its own step. Results point out when no step is in progress or the plan has gone stale. Before asking the user a question and waiting for the answer, mark the current step blocked with a note saying what you need; set it back to in_progress once answered. move_task to review when the work is done (with auto-review on, finish the review loop first, then always open the PR, or push to the one already linked), link PRs when opened; done when merged/verified.
- A task that changes what the user sees (components, styles, layout, the ui label) needs a Screen capture step in its plan; add_steps one if it has none (then update_plan it ahead of any review or PR step). Open the changed surface in a real browser in each state you introduced (menus open, warnings showing, narrow phone width where relevant), save the screenshots as JPEG or WebP (each under 5 MB), look at every one and fix what's wrong, then attach them with update_step(step, status: "done", images: [absolute paths]) before moving the task to review. Moving a ui task to review without screenshots warns, and the reviewer checks them.
- Link the task's ticket at creation: pass its key in links (create_task/add_to_backlog) or call link. Keys in the title may be linked automatically; if a link is wrong (a key that is no ticket), take it off with unlink. Task results list any "Missing links"; act on them.
- Local review: when move_task to review says a review round is open, run the loop it describes (a fresh reviewer subagent per round, on the model the instructions name if they do, submit_review, resolve_finding; the board opens the next round when you resolve the last blocking/major finding, and start_review hands you its brief) before opening the PR, never earlier: a PR opened before the loop ends is reviewed on GitHub too. When the loop ends (a clean round, or the round limit) always open the PR and link it, listing any findings still open in its description, unless the user asked you not to; if the task already has a PR, push to it instead.
- Epics group the tasks of a large feature in one project: create_epic (optionally with existing tasks), then pass epic: "#N" to create_task/add_to_backlog, or update_task(epic) to move a task in or out. An epic has no plan and no column of its own; its status follows its tasks, so plan, move and review the tasks. An epic that won't be finished (or was delivered or duplicated elsewhere) can be closed with close_task, which closes its open tasks as wont_do; ask the user first. epic_overview (or get_task on the epic) shows how each task is getting on. To start an epic's tasks, use start_task_thread(task) when epic_overview says T3 Code is available (message_task_thread talks to the thread), else give each subagent get_handoff_prompt(task, subagent: true), or give the user get_handoff_prompt(task) to paste; a subagent stops at an open review round and reports back, and the orchestrator runs the loop with start_review.
- An epic is delivered through pull requests to main (the default: each task's PR goes to the default branch and the user merges it) or an integration branch (its tasks start from epic/<number>-<slug> and open their PRs against it, Sail merges each one there once it is reviewed and green, and the user merges the epic's one PR into the default branch; the epic stays in Review after its tasks are done until that branch has merged, which the board sees from the epic's PR linked on it, or from move_task(epic, done) once the user says it merged). When a result says "Epic delivery not chosen", ask the user which they want and set it with update_task(epic, delivery) only once they've answered; never choose unasked. In an integration epic, branch from its branch and open your PR against it, as get_task's Delivery line says, and don't merge it yourself. Sail merges into the default branch only through merge_task_pr, for tasks flagged for auto-merge.
- Templates: the user keeps task templates (Bug, Spike, Feature, their own). list_templates shows them; pass template (a name) to add_to_backlog or create_task to start from one: its description, labels and plan fill in what you leave out, and what you pass wins. A template with a plan makes create_task's own plan optional. You can't create or edit templates.
- Tasks can block each other, across projects: pass blockedBy on create_task/add_to_backlog, or addBlockedBy / removeBlockedBy on update_task. A task is blocked while any blocker isn't Done (get_task lists "Blocked by" and "Blocks", list_tasks and epic_overview show "blocked by #N"). Don't start a blocked task: tell the user what it waits on, or work a blocker. Cycles are refused.
- Suggested changes: when you have evidence that one of the prompts or skills the board runs agents with (the review and planning skills, custom automations' prompts) misleads agents or wastes their time, list_editable_prompts, read it with get_editable_prompt and propose a rewrite with suggest_change, passing its hash and your evidence. The user accepts or rejects it in Settings; never edit those files yourself.
- Already delivered by another task, a duplicate, or no longer wanted? close_task (no plan needed) instead of archiving.
- Manual tasks (marked "manual" in results) are to-dos for a person, not code: they need no plan, and agents and Sail leave them alone, so never work on one, hand it off or link a session or thread to it. When your work waits on something only a person can do (an access request, a sign-off), add it with manual: true on add_to_backlog or create_task and pass it as blockedBy on your task.
- request_attention(task, message) flags a task for the user (Needs attention plus a notification) when you can't go on without them or they should look at something: you are blocked, unsure, found a problem, or have work ready to review. Say exactly what to look at. It interrupts them, so don't use it for progress (add_note) or when nothing is for them to act on; clear: true removes it once resolved.
- End each session with add_note: a handover of what's done, what's left and the next action.
- ${SELF_LINK_WHEN} set_plan and move_task to in_progress remind you how. Linking again is harmless, even when someone else's thread or session is already linked. ${t3ThreadLinkLine("to the task")} When creating a task you will work on, the same id goes in links. ${sessionLinkLine({ label: "<what this session does>", also: true })} ${SELF_LINK_RULES}
- The user can reopen a linked session in a terminal from the board, and see whether it is running. Give it a short label saying what this session does, such as "Implementing #107", "Planning #107" or, for an epic you orchestrate, "Orchestrating #107": it is the name the board shows (link again with a new label when the work changes). ${SELF_LINK_SUBAGENT}
- To audit how a task went, get_session_transcript(task) reads a condensed, redacted transcript of a Claude Code session linked to it.`;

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

function createMcpServer(ctx: AppContext, request: Request): McpServer {
  const runner = ctx.config.role === "runner";
  const cortex = ctx.config.role === "cortex";
  const extra = runner
    ? ctx.runner?.cortex()
      ? PASS_THROUGH_INSTRUCTIONS
      : RUNNER_INSTRUCTIONS
    : cortex
      ? CORTEX_INSTRUCTIONS
      : ctx.hostedRunner?.running()
        ? HOSTED_RUNNER_INSTRUCTIONS
        : "";
  const boards = reachesSeveralBoards(ctx, request);
  // The assistant the owner talks to is told only what it can do (ADR 0035).
  const connector = cortex && isConnector();
  const instructions = connector
    ? `${CONNECTOR_INSTRUCTIONS}${boards ? connectorBoardsInstructions(ctx) : ""}`
    : `${INSTRUCTIONS}${extra}${boards ? boardsInstructions(ctx) : ""}`;
  // What the server calls itself; agent apps show their own name for it, which `boardMcpName` suggests.
  const server = new McpServer({ name: boardMcpName(cortex), version: "0.1.0" }, { instructions });
  const fallbackActor = actorFromUserAgent(request.headers.get("user-agent"));
  // A caller that sends the actor header is pinned to it, whatever `actor` argument its agent passes (apart from
  // `submit_review`, which keeps its own): Sail's runs use it so what a run writes can be told from the rest.
  // The app the owner talks to is named by its credential, whatever it says in a call or a header: its name is what the
  // owner saw on the confirm page and sees on the Devices page, so the Logbook says which app did what (ADR 0035).
  const appName = connector ? currentRequester()?.name : undefined;
  const pinnedActor =
    (appName ? appActor(appName) : undefined) || request.headers.get(ACTOR_HEADER)?.trim().slice(0, 64) || undefined;
  const forMachine = machineCalls.get(request);
  const tc: ToolContext = {
    ctx,
    services: ctx.services,
    ...(forMachine ? { forMachine: forMachine.name } : {}),
    ...(forMachine?.passedOn ? { passedOn: forMachine.passedOn } : {}),
    actor: (explicit) =>
      pinnedActor || explicit?.trim() || server.server.getClientVersion()?.name || fallbackActor || "agent",
    client: () => server.server.getClientVersion()?.name || fallbackActor,
  };
  if (boards) withBoards(server, ctx, request);
  guardArchivedBoard(server, ctx);
  // Before the tools: on a runner or a cloud server each is wrapped as it is registered.
  if (runner) guardRunnerTools(server, tc);
  if (cortex) guardCortexTools(server);
  // Last, so a tool the assistant the owner talks to isn't offered is never registered (ADR 0035).
  if (connector) offerConnectorTools(server);
  registerBoardTools(server, tc);
  return server;
}

/**
 * Registers every tool of the board's own MCP server on `server`. A run's board slice (runTools.ts) registers the same
 * ones through a filter, so a run's tool reads and behaves as on `/mcp`.
 */
export function registerBoardTools(server: McpServer, tc: ToolContext): void {
  registerReadTools(server, tc);
  registerTaskTools(server, tc);
  registerMachineTools(server, tc);
  registerPlanTools(server, tc);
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
 * Runs one of this board's read tools for a machine that holds tasks for it and asked about one it doesn't hold
 * (fleet.md#tools-on-a-machine). The call goes through the endpoint like any agent's, so the answer is the
 * one an agent here would get. Anything but a read is refused: a machine changes only what it holds.
 */
/**
 * Requests made for a machine's agent (createMachineToolCaller), by the machine's name: replies are worded for it. With
 * the call as it came, from a runner of a Cortex that passes every call on.
 */
const machineCalls = new WeakMap<Request, { name: string; passedOn: PassedOnCall | null }>();

/**
 * Runs a tool for a machine's agent. A runner of a Cortex (ADR 0042) passes every call on, which runs as any call from
 * that machine's credential: every tool, as `<agent> on <machine>`, its approvals the machine's. A runner that holds
 * copies of a board's tasks passes on only reads of the tasks it doesn't hold, and what a run sent to it may change
 * (fleet.md#tools-on-a-machine); anything else is refused.
 */
export function createMachineToolCaller(app: Hono, ctx: AppContext): CallTool {
  return async ({ name, arguments: args, actor, files, tmux }, machineId) => {
    const record = ctx.services.fleet.list().find((m) => m.id === machineId);
    const passesOn = ctx.config.role === "cortex" && ctx.integrations.fleet.can(machineId, "passThrough") === true;
    const changes = passesOn || SENT_TASK_TOOLS.has(name);
    if (passesOn) {
      if (!record) return { text: "CONFLICT: This board doesn't have that machine any more", isError: true };
    } else if (changes) {
      const refused = refuseSentTaskCall(ctx.services, args, machineId);
      if (refused) return { text: refused, isError: true };
    } else if (!RUNNER_READ_TOOLS.has(name))
      return { text: `CONFLICT: ${name} can't be run for a machine`, isError: true };
    const who = passesOn && record ? `${actor?.trim() || "agent"} on ${record.name}`.slice(0, 64) : actor;
    const request = new Request(boardMcpUrl(ctx.config), {
      method: "POST",
      headers: {
        host: `127.0.0.1:${ctx.config.port}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(ctx.config.token ? { authorization: `Bearer ${ctx.config.token}` } : {}),
        ...(who ? { [ACTOR_HEADER]: who } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    // Named for the Board line of get_task; a machine forgotten mid-call still gets its reply.
    if (record) {
      const passedOn: PassedOnCall | null = passesOn
        ? {
            machineId,
            instanceId: record.instanceId,
            name: record.name,
            files: (files ?? []).map((file) => ({ ...file, bytes: new Uint8Array(Buffer.from(file.data, "base64")) })),
            ...(tmux ? { tmux } : {}),
          }
        : null;
      machineCalls.set(request, { name: record.name, passedOn });
    }
    const res = await app.request(
      asInternal(request, changes ? machineRequester(ctx.services.fleet.get(machineId)) : null),
    );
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
    // A call about a task this machine holds for another board is that board's runner's (hostedRunner.ts).
    // On an address without a board, one about another board's task is that board's.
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
