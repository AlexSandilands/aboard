import {
  AttachmentReply,
  BRAND,
  CallToolReply,
  FoundTaskReply,
  MACHINE_IMAGE_PREFIX,
  taskLabel,
  type CarriedFile,
  type T3ThreadRef,
} from "@repo/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { defaultRunGit } from "../integrations/backup.ts";
import {
  ASK_WITHIN_MS,
  CortexUnreachableError,
  answerLost,
  LONG_ASK_WITHIN_MS,
  unavailable,
  type CortexLink,
} from "../integrations/fleet/cortexLink.ts";
import { messageOf } from "../integrations/util.ts";
import { readImageFile } from "../services/attachments.ts";
import { mainCheckoutOf, repositoryRootOf } from "../services/projects.ts";
import type { Services } from "../services/types.ts";
import { errorResult, findProject, textResult, type ToolContext } from "./shared.ts";

// The tools on a runner (docs/features/fleet.md#tools-on-a-machine). Agents there call 127.0.0.1 as on a
// board, and the tools are the same ones: they act on the tasks the runner holds. What differs is decided here,
// before a tool runs: a read of anything else is passed to the board, a change to anything else is refused, and a
// new task gets its number from the board when the board can be reached.

/**
 * Tools that only read, which a runner may pass to its board and a board runs for a runner. A tool not listed is
 * never run on a machine's say-so.
 */
export const RUNNER_READ_TOOLS: ReadonlySet<string> = new Set([
  "board_overview",
  "board_logbook",
  "list_projects",
  "list_templates",
  "list_machines",
  "list_tasks",
  "get_task",
  "epic_overview",
  "get_handoff_prompt",
  "list_editable_prompts",
  "get_editable_prompt",
]);

/**
 * What an agent sent here for a task this machine doesn't hold (ADR 0032) may change of that one task, on the board's
 * own copy. The board checks that such a run is going.
 */
export const SENT_TASK_TOOLS: ReadonlySet<string> = new Set(["add_note", "link", "request_attention", "update_step"]);

/** On the board: why a machine can't change the task a call names, or null when a run on it is going there. */
export function refuseSentTaskCall(
  services: Pick<Services, "tasks" | "sail">,
  args: Record<string, unknown>,
  machineId: string,
): string | null {
  const refuse = (label: string) =>
    `CONFLICT: ${label} isn't held by this machine and no run of ${BRAND.name} Sail is going for it there, so it can't be changed from it.`;
  if (typeof args.task !== "string") return refuse("That task");
  try {
    const task = services.tasks.summary(services.tasks.resolveId(args.task));
    const going = services.sail
      .runsForTask(task.id)
      .some((run) => run.sentTo?.id === machineId && run.status === "running" && !run.dryRun);
    return going ? null : refuse(taskLabel(task));
  } catch {
    return refuse(args.task);
  }
}

/** The read tools that list tasks: answered here, they show only what this machine holds, and say so. */
const TASK_LISTS: ReadonlySet<string> = new Set(["board_overview", "board_logbook", "list_tasks"]);

/** Tools that make a task, which takes a number. */
const CREATING_TOOLS: ReadonlySet<string> = new Set(["add_to_backlog", "create_task"]);

/** Tools that act on the board itself (its threads, Sail, pull requests, prompts), which a runner has none of. */
const BOARD_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "create_epic",
  "merge_task_pr",
  "start_task_thread",
  "message_task_thread",
  "retry_sail_run",
  "draft_automation",
  "suggest_change",
  "get_session_transcript",
]);

export const RUNNER_INSTRUCTIONS =
  "\n- This server runs on a machine working for the user's board, which get_task's Board line names. It holds only the tasks the board handed to it: " +
  "those you can change as usual, and every change reaches the board. Other tasks can be read while the board is " +
  "reachable (the read is passed on to it) and can't be changed from here, even one set to run on this machine, " +
  "until the board hands it over: when work starts on it, or when the user picks this machine under Run on in the " +
  "task's panel. If Sail started you here for one of those, you can still use add_note, link, update_step and " +
  "request_attention on it while the board is reachable. A task you create here belongs to this " +
  "machine until the board takes it back; made while the board can't be reached, it gets the machine's prefix in " +
  'its number ("#E7"), which it keeps. Epics, Sail, where a task runs, starting or messaging threads and merging are the ' +
  "board's. Link your own session or T3 Code thread with link as usual: the link records that it is on this " +
  "machine, so the board opens it here. A task that is finished (Done, Won't do or archived) goes back to the board " +
  "by itself once nothing works on it here, and this machine then removes its worktrees that hold nothing unpushed: " +
  "push your work before you finish a task. The user can also move a task to another machine for a new session; " +
  "the board waits until nothing here is unpushed or uncommitted, so push as you go. The machine may work for " +
  "several boards of one server, each with its own tasks here: a call goes to the board whose task, project or " +
  "folder it names. Two boards can use the same task number, so when a number names a task of each, the call is " +
  "refused with both tasks' ids: call again with the id of the one you mean.";

/**
 * Appended on a machine that works for a Cortex (ADR 0042): every call goes to the board there, except one about the
 * tasks the machine holds to work on, which is answered on their copy (until #405 removes the copies). In place of
 * `RUNNER_INSTRUCTIONS`.
 */
export const PASS_THROUGH_INSTRUCTIONS =
  "\n- This server runs on one of the user's machines, which works for their board on Cortex (get_task's Board line). " +
  "Your calls here go to Cortex and act on the board itself, so you can read and change any task, epic or project " +
  "there, with Cortex's own rules, and a task you create gets its number there. A task handed to this machine to work " +
  "on (get_task says Held by: this machine) is read and changed on its copy here instead, which reaches the board by " +
  "itself, also while Cortex is out of reach; that changes nothing in how you call. " +
  "Pass workspacePath (and update_task's moveToWorkspacePath) as usual: a folder of a project set up on this machine names that project on Cortex, and a " +
  "folder with a git remote names the project with that repository. A folder with no git remote names a project of its " +
  "own on Cortex, that folder on this machine, made the first time you name it; its tasks run on this machine only. Paths you pass, such as update_step's images, are " +
  "read on this machine and sent along. Link your own session or T3 Code thread with link as usual, or a thread with " +
  "the task you create: the link records that it is on this machine, so the board opens it here. Custom automations " +
  "are Cortex's: draft_automation saves a new one switched off, with no import page, until the user says yes to it, " +
  "and get_automation reads them. A task's images that get_task lists are fetched to this " +
  "machine and named by their path here. Starting or messaging T3 Code threads and reading session transcripts are " +
  "for the user on the board, not for you here, and start_review works only on a task this machine holds.\n" +
  "- When Cortex can't be reached, every call not about such a task answers UNAVAILABLE with its address and since " +
  "when, and nothing is queued: keep working on the code, try the call again later, and tell the user if it keeps " +
  "failing. Don't make a note of it elsewhere or file the work somewhere else. An UNAVAILABLE that says the answer was " +
  "lost means the call may have been made: read the task again before you repeat it.\n" +
  "- The machine may work for several boards of Cortex: a call goes to the board whose task, project or folder it " +
  "names. Two boards can use the same task number, so when a number names a task of each, the call is refused with " +
  "both tasks' ids: call again with the id of the one you mean.";

/**
 * Appended to a board's instructions while it also runs tasks for another board (hostedRunner.ts): agents working for
 * either call this one server.
 */
export const HOSTED_RUNNER_INSTRUCTIONS =
  "\n- This machine also runs tasks for another server's boards. A task it holds for one of them is read and changed " +
  "through this same server: name it as usual and the call goes to that board's copy, as does any call with a " +
  "workspacePath in one of its worktrees. Its tasks never appear in this board's lists. When a task number is used " +
  "by more than one board, the call is refused with each task's id: call again with the id of the one you mean.";

type Args = Record<string, unknown>;

/** Whether an agent is at work here for something this machine holds no task for. */
const hasSentRun = (services: Pick<Services, "sail">): boolean =>
  services.sail.status().active.some((run) => run.taskId === null && services.sail.adopted(run.id) !== null);

/** The task references a call names, wherever a tool takes them. */
export function taskRefs(args: Args): string[] {
  const refs: string[] = [];
  for (const key of ["task", "epic"]) if (typeof args[key] === "string") refs.push(args[key]);
  if (Array.isArray(args.tasks)) refs.push(...args.tasks.filter((t): t is string => typeof t === "string"));
  return refs;
}

/** The arguments that change an existing task's blockers (update_task). */
const BLOCKER_ARGS = ["addBlockedBy", "removeBlockedBy"] as const;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** Tools that may take a while on Cortex itself: a merge, or a task made from a ticket or an issue it reads first. */
const LONG_TOOLS: ReadonlySet<string> = new Set(["merge_task_pr", "create_task", "add_to_backlog"]);

/**
 * What Cortex's MCP refuses to every agent (cortexTools.ts): it starts and messages threads and reads transcripts only
 * for its own page and Sail's runs. Refused on the machine in words that fit it.
 */
const THREAD_TOOLS: ReadonlySet<string> = new Set([
  "start_task_thread",
  "message_task_thread",
  "get_session_transcript",
]);

/** A call as Cortex runs it (`CallToolParams`), before the agent's name is added. */
interface Prepared {
  args: Args;
  files: CarriedFile[];
  /** For a link: the terminal found for the session, taken once Cortex has the link. */
  terminal: { tmux: string; take: () => void } | null;
  /** The `origin` read for each folder the arguments now name, which Cortex records as the folder's remote. */
  origins: Record<string, string>;
}

/** The arguments that name a folder on this machine, and what each becomes on Cortex. */
interface FolderArgument {
  folder: string;
  projectId: string;
  repository: string;
}
const FOLDER_ARGUMENTS: readonly FolderArgument[] = [
  { folder: "workspacePath", projectId: "projectId", repository: "repository" },
  { folder: "moveToWorkspacePath", projectId: "moveToProjectId", repository: "moveToRepository" },
];

/**
 * Wraps every tool registered on `server` after this call, for a runner. A runner of a Cortex passes every call on
 * (`passEveryCallOn`). Otherwise each call is looked at first and either answered here (passed to the board, or
 * refused) or left to the tool.
 */
export function guardRunnerTools(server: McpServer, tc: ToolContext): void {
  const cortex = tc.ctx.runner?.cortex() ?? null;
  if (cortex) return passEveryCallOn(server, tc, cortex);
  const { services } = tc;
  const { bridge } = tc.ctx.integrations.runnerHost;
  const machine = () => services.settings.get().machineName;

  /** What a reference names here: a task this machine holds, one it only knows of, or nothing. */
  const known = (ref: string): { held: boolean; label: string } => {
    try {
      const task = services.tasks.summary(services.tasks.resolveId(ref));
      return { held: services.workingCopies.role(task.id) === "held", label: taskLabel(task) };
    } catch {
      return { held: false, label: ref.startsWith("#") || ref.length > 12 ? ref : `#${ref}` };
    }
  };

  /** The call as the board should run it: a folder here names the board's project by its id. */
  const forBoard = (args: Args): Args | null => {
    if (typeof args.workspacePath !== "string") return args;
    const project = findProject(services, { workspacePath: args.workspacePath });
    const boardId = project ? services.workingCopies.boardProjectId(project.id) : null;
    if (!boardId) return null;
    const { workspacePath: _path, ...rest } = args;
    return { ...rest, projectId: boardId };
  };

  const passOn = async (name: string, args: Args): Promise<CallToolResult> => {
    const reply = CallToolReply.parse(await bridge.request("callTool", { name, arguments: args, actor: tc.actor() }));
    return reply.isError ? errorResult(reply.text) : textResult(reply.text);
  };

  /** The answer to give without running the tool, or null to run it. */
  const before = async (name: string, args: Args): Promise<CallToolResult | null> => {
    if (BOARD_ONLY_TOOLS.has(name)) {
      return errorResult(
        `CONFLICT: ${name} works on the user's board, not on ${machine()}, a machine that holds tasks for it.`,
      );
    }
    const refs = taskRefs(args).map(known);
    const foreign = refs.filter((ref) => !ref.held);

    if (RUNNER_READ_TOOLS.has(name)) {
      // What this machine holds is read here: its copy is the newest there is.
      if (refs.length > 0 && foreign.length === 0) return null;
      const passed = forBoard(args);
      if (bridge.reachable() && passed) {
        try {
          return await passOn(name, passed);
        } catch {
          // The board went away between the check and the answer: as below.
        }
      }
      if (foreign.length > 0) {
        return errorResult(
          `CONFLICT: ${foreign.map((f) => f.label).join(", ")} isn't held by ${machine()}, and the board can't be ` +
            "reached from it right now, so it can't be read here. Try again once the board is back.",
        );
      }
      return null;
    }

    const target = typeof args.task === "string" ? known(args.task) : null;
    if (target && !target.held && SENT_TASK_TOOLS.has(name) && bridge.reachable() && hasSentRun(services)) {
      try {
        return await passOn(name, args);
      } catch {
        // The board went away between the check and the answer: as below.
      }
    }
    if (target && !target.held) {
      return errorResult(
        `CONFLICT: ${target.label} isn't held by ${machine()}, so it can't be changed here; only the tasks handed ` +
          `to this machine can. Change it on the board, or ask the user to hand it over: they pick ${machine()} under ` +
          "Run on in the task's panel on the board (again, if it is set to it already).",
      );
    }

    if (CREATING_TOOLS.has(name) && bridge.reachable()) {
      try {
        const { number } = (await bridge.request("allocateNumber", {})) as { number: number };
        if (Number.isSafeInteger(number)) services.workingCopies.offerNumber(number);
      } catch {
        // The task takes the machine's own prefixed number instead.
      }
    }
    return null;
  };

  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  type Handler = (args: Args, extra: unknown) => CallToolResult | Promise<CallToolResult>;
  server.registerTool = ((name: string, config: unknown, handler: Handler) =>
    register(name, config, async (args: Args, extra: unknown) => {
      const early = await before(name, args);
      if (early) return early;
      const result = await handler(args, extra);
      // A list answered here, without the board, is only this machine's part of it.
      if (TASK_LISTS.has(name) && taskRefs(args).length === 0 && !result.isError) {
        const first = result.content[0];
        if (first?.type === "text") {
          const why = bridge.reachable() ? "" : ": the board can't be reached from it right now";
          first.text = `This shows only the tasks ${machine()} holds${why}.\n\n${first.text}`;
        }
      }
      return result;
    })) as typeof server.registerTool;
}

/**
 * A runner of a Cortex keeps no copies (ADR 0042): every tool an agent here calls runs on Cortex, as `<agent> on
 * <machine>`, and its answer is the agent's. The tools registered here describe them; none runs here. What the call
 * names on this machine is turned into what Cortex knows: a folder into its project, the image files it names into
 * their bytes, a session the board opened here into its terminal; and the images of a task Cortex names are fetched
 * and saved here, so the agent can open them. While Cortex can't be reached, every call is refused and nothing queued.
 */
function passEveryCallOn(server: McpServer, tc: ToolContext, cortex: CortexLink): void {
  const { services, ctx } = tc;
  const machine = () => services.settings.get().machineName;

  /**
   * Cortex's project for a folder here: the one the user chose it for, else the repository its `origin` names, else the
   * folder on this machine.
   */
  const projectOf = async (path: string, ids: FolderArgument, origins: Record<string, string>): Promise<Args> => {
    const project = findProject(services, { workspacePath: path });
    const boardId = project ? services.workingCopies.boardProjectId(project.id) : null;
    if (boardId) return { [ids.projectId]: boardId };
    const origin = await defaultRunGit(["remote", "get-url", "origin"], path).catch(() => null);
    const repository = origin?.code === 0 ? origin.stdout.trim() : "";
    // The folder too: without a remote it is the project's key (cortex.md#projects-by-machine-and-folder), and with one
    // it still names the project it was keyed as before it had one. Cortex adds which machine from the connection,
    // never from the call. A checkout's root, as a board on a computer makes one: a worktree's main checkout, or the
    // folder itself when it isn't in a repository.
    const root = mainCheckoutOf(path)?.main ?? repositoryRootOf(path);
    if (repository) origins[root] = repository;
    const folder = { [ids.folder]: root };
    return repository ? { [ids.repository]: repository, ...folder } : folder;
  };

  /**
   * A session the board opened here in a terminal, that links itself (Codex): which terminal is this machine's to say.
   * Only by the launch token, for the task the terminal was opened for (Cortex says which task the agent's reference
   * names); never guessed, as whether the session is linked already is Cortex's to know. Returns a way to take it.
   */
  const terminalOf = async (task: string, session: Args): Promise<{ tmux: string; take: () => void } | null> => {
    const { harness, sessionId, cwd, launch } = session;
    if (typeof harness !== "string" || typeof sessionId !== "string" || typeof cwd !== "string") return null;
    if (typeof launch !== "string") return null;
    const found = await cortex
      .ask("findTask", { ref: task })
      .then((reply) => FoundTaskReply.parse(reply))
      .catch(() => null);
    if (!found) return null;
    const asked = { taskId: found.id, harness: harness as never, sessionId, cwd, launch };
    const { interactive } = ctx.integrations.runnerHost;
    const tmux = interactive.terminalFor(asked, { keep: true });
    return tmux ? { tmux, take: () => interactive.terminalFor(asked) } : null;
  };

  /** A thread in this machine's T3 Code, from its id or a link to it; null for a value that isn't one. */
  const threadOf = async (value: string): Promise<T3ThreadRef | null> => {
    try {
      const { input } = await ctx.integrations.resolveLinkInput({ value });
      return input.t3Thread ?? null;
    } catch {
      // Not one T3 Code here knows: Cortex reads the value as it was.
      return null;
    }
  };

  /** The call as Cortex runs it, with the files it names on this machine and, for a link, the session's terminal. */
  const prepare = async (name: string, args: Args): Promise<Prepared> => {
    let out: Args = { ...args };
    const origins: Record<string, string> = {};
    for (const ids of FOLDER_ARGUMENTS) {
      const path = out[ids.folder];
      if (typeof path !== "string") continue;
      const { [ids.folder]: _folder, ...rest } = out;
      out = { ...rest, ...(await projectOf(path, ids, origins)) };
    }
    const files: CarriedFile[] = [];
    if (Array.isArray(out.images)) {
      for (const path of out.images) {
        if (typeof path !== "string") continue;
        const file = readImageFile(path);
        files.push({
          path,
          filename: file.filename,
          mime: file.mime,
          data: Buffer.from(file.bytes).toString("base64"),
        });
      }
    }
    // A T3 Code thread is in this machine's T3 Code: only this machine can read a bare id, and the link says where.
    if (name === "link" && (typeof out.value === "string" || out.t3Thread)) {
      const { input } = await ctx.integrations.resolveLinkInput({
        ...(typeof out.value === "string" ? { value: out.value } : {}),
        ...(out.t3Thread ? { t3Thread: out.t3Thread as never } : {}),
      });
      const { value: _value, t3Thread: _thread, ...rest } = out;
      out = {
        ...rest,
        ...(input.value ? { value: input.value } : {}),
        ...(input.t3Thread ? { t3Thread: input.t3Thread } : {}),
      };
    }
    // The same for a thread a new task is made with (create_task, add_to_backlog, create_epic): the first the links
    // name goes as its t3Thread. Any other is left as it was, and Cortex says why it isn't linked.
    if (name !== "link" && Array.isArray(out.links)) {
      let thread = (out.t3Thread as T3ThreadRef | undefined) ?? null;
      const links: unknown[] = [];
      for (const value of out.links) {
        const found = typeof value === "string" && !thread ? await threadOf(value) : null;
        if (found) thread = found;
        else links.push(value);
      }
      out = { ...out, links, ...(thread ? { t3Thread: thread } : {}) };
    }
    const session = out.agentSession;
    let terminal: Prepared["terminal"] = null;
    if (name === "link" && session && typeof session === "object" && typeof out.task === "string") {
      // Only this machine says which terminal: sent beside the arguments, never as the agent's own.
      const { tmux: _theirs, ...ref } = session as Record<string, unknown>;
      // Looked up, not taken: it is taken once Cortex has the link, so a call that fails can be made again.
      terminal = await terminalOf(out.task, session as Args);
      out = { ...out, agentSession: ref };
    }
    return { args: out, files, terminal, origins };
  };

  /** The reply with each image Cortex named fetched and saved here, by the path the agent can open. */
  const withImages = async (text: string): Promise<string> => {
    const pattern = new RegExp(`${MACHINE_IMAGE_PREFIX}([0-9a-zA-Z-]{8,64})`, "g");
    const ids = [...new Set([...text.matchAll(pattern)].map((m) => m[1]!))];
    if (ids.length === 0) return text;
    const paths = new Map<string, string>();
    for (const id of ids) {
      try {
        const image = AttachmentReply.parse(await cortex.ask("attachment", { id }));
        // Beside this machine's own images, in its data dir, not in a temp folder other users can read.
        paths.set(id, services.attachments.keepFetched(id, image.mime, Buffer.from(image.data, "base64")));
      } catch {
        // Named as it was: the agent can still ask the user for it.
      }
    }
    return text.replace(pattern, (whole, id: string) => paths.get(id) ?? whole);
  };

  const passOn = async (name: string, args: Args): Promise<CallToolResult> => {
    let prepared: Prepared;
    try {
      prepared = await prepare(name, args);
    } catch (error) {
      return errorResult(`VALIDATION: ${messageOf(error)}`);
    }
    const actor = tc.actor(typeof args.actor === "string" ? args.actor : undefined);
    try {
      const reply = CallToolReply.parse(
        await cortex.ask(
          "callTool",
          {
            name,
            arguments: prepared.args,
            actor,
            ...(prepared.files.length ? { files: prepared.files } : {}),
            ...(prepared.terminal ? { tmux: prepared.terminal.tmux } : {}),
            ...(Object.keys(prepared.origins).length ? { origins: prepared.origins } : {}),
          },
          LONG_TOOLS.has(name) ? LONG_ASK_WITHIN_MS : ASK_WITHIN_MS,
        ),
      );
      if (!reply.isError) prepared.terminal?.take();
      const text = await withImages(reply.text);
      return reply.isError ? errorResult(text) : textResult(text);
    } catch (error) {
      if (error instanceof CortexUnreachableError) {
        // Sent and not answered: it may have been made, so the agent looks before it makes it again.
        return errorResult(error.sent ? answerLost(cortex, error) : unavailable(cortex, machine()));
      }
      return errorResult(`CONFLICT: ${cortex.board.name} refused the call from ${machine()}: ${messageOf(error)}`);
    }
  };

  /**
   * Whether every task the call names is one this machine holds: one handed to it to work on. Its copy is changed
   * here, as before, and reaches Cortex with the machine's log; the work on it (its review loop, its sessions) reads
   * that copy. Until held copies go for good (ADR 0042), the rest of the board is Cortex's.
   */
  const heldHere = (args: Args): boolean => {
    // A blocker is a task too: only this machine's copies are changed here, so a relation to one it doesn't hold is
    // Cortex's to make, which keeps both tasks' sides of it.
    const refs = [...taskRefs(args), ...BLOCKER_ARGS.flatMap((key) => strings(args[key]))];
    return (
      refs.length > 0 &&
      refs.every((ref) => {
        try {
          return services.workingCopies.role(services.tasks.resolveId(ref)) === "held";
        } catch {
          return false;
        }
      })
    );
  };

  /**
   * The refusal for a call that needs this machine's own copy of the task, or that Cortex answers only for its own page
   * and Sail's runs; null for any other. Cortex's own refusal would say a runner is needed, to an agent on one.
   */
  const refusedHere = (name: string, args: Args): string | null => {
    if (THREAD_TOOLS.has(name)) {
      return (
        `CONFLICT: ${name} isn't available to an agent on ${machine()}: ${cortex.board.name} starts and messages T3 Code ` +
        "threads and reads transcripts from the task's panel and in Sail's runs. Ask the user to do it there."
      );
    }
    if (name === "start_review" && !heldHere(args)) {
      const task = typeof args.task === "string" ? args.task : "The task";
      return (
        `CONFLICT: Local review of ${task} runs on the machine working on it, and ${machine()} doesn't hold it. A task ` +
        `comes to a machine when work on it starts there: ask the user to choose ${machine()} under Run on in the ` +
        `task's panel and start the work (a session, or Sail), then call start_review from that work.`
      );
    }
    return null;
  };

  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  type Handler = (args: Args, extra: unknown) => CallToolResult | Promise<CallToolResult>;
  server.registerTool = ((name: string, config: { inputSchema?: unknown }, handler: Handler) =>
    register(name, config, (args: Args, extra: unknown) => {
      // A tool with no input is called with only the request's extras, and names no task.
      if (!config.inputSchema) return passOn(name, {});
      const input = args ?? {};
      const refused = refusedHere(name, input);
      if (refused) return errorResult(refused);
      // A new task is always Cortex's, numbered there, even one in a held epic or blocked only by held tasks.
      if (!BOARD_ONLY_TOOLS.has(name) && !CREATING_TOOLS.has(name) && heldHere(input)) return handler(input, extra);
      return passOn(name, input);
    })) as typeof server.registerTool;
}
