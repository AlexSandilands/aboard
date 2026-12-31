import {
  boardBasePath,
  movedAwayMessage,
  MovedAwayDetails,
  READING_COMMAND_TOOLS,
  splitBoardPath,
  taskLabel,
  type ChooseBoardParams,
  type ListedBoard,
  type MovedAwayNow,
} from "@repo/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AppContext } from "../app.ts";
import type { Boards, BoardSummary, ReadableBoard } from "../boards/types.ts";
import { placeOf, taskRefsOf, toolCallOf, type ToolCall } from "../http/toolCall.ts";
import { AppError } from "../errors.ts";
import type { ProjectRef } from "../services/types.ts";
import { isConnector, run, textResult } from "./shared.ts";

// Which board a tool call is for (docs/features/mcp.md#several-boards, ADR 0033). Agents have one connection, the
// server's `/mcp`, so the board comes out of what a call names: a board, a task, a folder, a repository or a project. The
// address `/b/<id>/mcp` is that board's alone, and so is every call there: what a board starts itself gets that one.

/** The tools that change nothing, which may fall back on the default board. mcp.test.ts holds it to their annotations. */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  ...READING_COMMAND_TOOLS,
  "board_overview",
  "board_logbook",
  "list_boards",
  "list_projects",
  "list_machines",
  "list_tasks",
  "get_task_image",
  "epic_overview",
  "get_handoff_prompt",
  "get_session_transcript",
  "list_editable_prompts",
  "get_editable_prompt",
  "get_automation",
  "social_read",
]);

/**
 * The tools that change something and take no project to say which board it is for. From an agent on a machine, a call
 * without `board` is the default board's, where its reads of the same things go. boardRouting.test.ts holds it to their
 * arguments.
 */
export const NAMELESS_TOOLS: ReadonlySet<string> = new Set(["draft_automation", "suggest_change", "social_post"]);

/** How a call reached a board: by what it named, or because it named nothing. A request without one came by address. */
const routed = new WeakMap<Request, { byDefault: boolean }>();

const strings = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];

type Args = Record<string, unknown>;

/** Every task a call names, whatever it is to it: they are all on one board. Shared with a runner's router. */
const taskRefs = taskRefsOf;

const idOf = ({ ctx }: ReadableBoard, ref: string): string | null => {
  try {
    return ctx.services.tasks.resolveId(ref);
  } catch {
    return null;
  }
};

/** Where the task `ref` names went, when it moved away from `board`; null otherwise. */
const movedFrom = ({ ctx }: ReadableBoard, ref: string): MovedAwayNow | null => {
  try {
    ctx.services.tasks.resolveId(ref);
    return null;
  } catch (error) {
    const details = error instanceof AppError ? MovedAwayDetails.safeParse(error.details) : null;
    return details?.success ? details.data.movedAway : null;
  }
};

/** Whether one of `refs` names the project the moved task is in now, on the board that has it. */
const movedProjectNamed = (readable: readonly ReadableBoard[], moved: MovedAwayNow, refs: ProjectRef[]): boolean => {
  const now = moved.now;
  const board = now ? readable.find((b) => b.id === now.boardId) : undefined;
  if (!now || !board) return false;
  const { projects, tasks } = board.ctx.services;
  try {
    const { projectId } = tasks.summary(now.taskId);
    return refs.some((ref) => {
      try {
        return projects.resolve(ref).id === projectId;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
};

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");

/** What an archived board is, for an agent: one that moved says where, so its work goes there. */
const archivedAs = (board: Pick<BoardSummary, "moved">): string =>
  board.moved ? `${board.moved.state} to ${board.moved.to}, read-only` : "archived, read-only";

const stateOf = (board: BoardSummary): string =>
  board.state === "archived" ? ` (${archivedAs(board)})` : board.state === "failed" ? " (couldn't be opened)" : "";

/** The server's boards in one line, as refusals and instructions name them. */
export const boardNames = (boards: Boards): string =>
  boards
    .all()
    .map((board) => `"${board.name}"${stateOf(board)}`)
    .join(", ");

/** The sentence to answer with instead of a board's answer. */
interface Refused {
  refused: string;
}

export type BoardChoice = { board: ReadableBoard; byDefault: boolean } | Refused;

const refuse = (code: "CONFLICT" | "NOT_FOUND" | "VALIDATION", why: string, boards: Boards, ask: string): Refused => ({
  refused: `${code}: ${why} ${ask} The boards here: ${boardNames(boards)}.`,
});

/**
 * The board `ref` names by its id, by its name in any case, or as the address of its pages has it; null for none.
 * Another board's address can read like a board's name ("Home!" is at `/b/home/`): then it is refused rather than guessed.
 */
export const findBoard = (boards: Boards, ref: string): BoardSummary | Refused | null => {
  const all = boards.all();
  const typed = ref.trim();
  const name = typed.toLowerCase();
  const byId = all.find((b) => b.id === name);
  if (byId) return byId;
  const byName = all.find((b) => b.name.toLowerCase() === name);
  // Whatever the case, as the page at such an address opens too: a link may have been typed.
  const at = boards.atAddress(name);
  const byAddress = all.find((b) => b.id === at);
  if (byName && byAddress && byName !== byAddress) {
    return {
      refused:
        `CONFLICT: "${typed}" is the name of the board "${byName.name}" (id ${byName.id}) and what the address of ` +
        `"${byAddress.name}" (id ${byAddress.id}) has. Pass the id of the one you mean; ask the user if you don't know which.`,
    };
  }
  return byName ?? byAddress ?? null;
};

/** What an agent on a machine from before its tools took `board` is told instead of "Pass board". */
const NAME_ONE =
  "Name a task by its id, or a project by its projectId, of the board you mean; ask the user if you don't know which.";

/**
 * The board of a call to an address that names none. A read that names nothing is the default board's. A call that could
 * be about two is refused, and so is a write that says nothing of where it belongs: it would be a guess, and only a
 * folder or repository that no board knows has an answer of its own, the default board.
 */
export function chooseBoard(
  boards: Boards,
  { name, args }: Pick<ToolCall, "name" | "args">,
  /**
   * `onMachine`: from a machine's agent, naming the project `onMachine`, as the machine read it. `takesBoard`: false when
   * the agent's tools have no `board`, so no refusal asks for it. `writes`: for a command, which is no tool by its name.
   */
  {
    strict = false,
    onMachine,
    takesBoard = true,
    writes = !READ_TOOLS.has(name),
  }: { strict?: boolean; onMachine?: ProjectRef; takesBoard?: boolean; writes?: boolean } = {},
): BoardChoice {
  const passBoard = (ask: string): string => (takesBoard ? ask : NAME_ONE);
  const readable = boards.readable();
  const byDefault = (): BoardChoice => {
    const board = readable.find((b) => b.id === boards.defaultId());
    if (board) return { board, byDefault: true };
    const summary = boards.all().find((b) => b.id === boards.defaultId());
    return refuse(
      "CONFLICT",
      `The default board "${summary?.name}" couldn't be opened.`,
      boards,
      passBoard("Pass board."),
    );
  };

  const [wanted] = strings(args.board);
  if (wanted?.trim()) {
    const named = findBoard(boards, wanted);
    if (!named) return refuse("NOT_FOUND", `There is no board "${wanted.trim()}" here.`, boards, "Pass one of them.");
    if ("refused" in named) return named;
    const board = readable.find((b) => b.id === named.id);
    return board
      ? { board, byDefault: false }
      : refuse(
          "CONFLICT",
          `The board "${named.name}" couldn't be opened: ${(named.error ?? "no reason is known").replace(/\.$/, "")}.`,
          boards,
          "Tell the user; pass another one only if you meant it.",
        );
  }

  const failed = boards.all().filter((b) => b.state === "failed");
  // An app the user talks to has no folder that settles it, and the user may say "#12" of the board they have in mind,
  // which may not be the board that has a #12: what it changes names its board, or ids that only one board has.
  if (strict && writes && readable.filter((b) => !b.archived).length + failed.length > 1) {
    const refs = taskRefs(args);
    const byIds = refs.length > 0 ? refs.every(isId) : strings(args.projectId).length > 0;
    if (!byIds) {
      return refuse(
        "VALIDATION",
        "A change has to name its board here: each board has its own task numbers.",
        boards,
        "Pass board, and ask the user which one they mean if they haven't said.",
      );
    }
  }
  const place: ProjectRef = onMachine ?? placeOf(args);
  const places = place.projectId || place.workspacePath || place.repository ? [place] : [];
  const knownTo = (ref: ProjectRef) => readable.filter((b) => b.ctx.services.projects.knows(ref));
  const placed = new Set(places.flatMap(knownTo));
  // Only a hint: a session may run anywhere.
  const cwd = strings((args.agentSession as Args | undefined)?.cwd);
  const around = placed.size > 0 ? placed : new Set(cwd.flatMap((workspacePath) => knownTo({ workspacePath })));

  const found = taskRefs(args)
    .map((ref) => ({ ref, on: readable.filter((b) => idOf(b, ref) !== null) }))
    .filter(({ on }) => on.length > 0);
  // A number from before a project moved to another board: where it is now, or that it now names two tasks.
  for (const ref of taskRefs(args).filter((r) => !isId(r))) {
    const pointers = readable.flatMap((b) => {
      const away = movedFrom(b, ref);
      return away ? [{ from: b, away }] : [];
    });
    if (pointers.length === 0) continue;
    // Several boards may have left a task with this number, each a different one; a task that moved twice leaves two
    // pointers to itself.
    const moved = [...new Map(pointers.map(({ away }) => [away.pointer.taskId, away])).values()];
    const movedIds = new Set(moved.map((m) => m.pointer.taskId));
    const others = readable.flatMap((b) => {
      const id = idOf(b, ref);
      return id && !movedIds.has(id) ? [{ board: b, task: b.ctx.services.tasks.summary(id) }] : [];
    });
    if (moved.length === 1 && others.length === 0 && found.some((f) => f.ref === ref)) continue;
    // The project or folder the call names is on a board where the number is a task of its own, and is neither on a
    // board the old number was left on nor a project a task moved with: it means that task, as it did before anything
    // moved. An agent of a moved project still has the old numbers in mind, so it is asked which it means.
    const hint = placed.size > 0 ? placed : around;
    const hintRefs = placed.size > 0 ? places : cwd.map((workspacePath) => ({ workspacePath }));
    const namesMoved = moved.some((m) => movedProjectNamed(readable, m, hintRefs));
    const leftHere = pointers.some(({ from }) => hint.has(from));
    if (!namesMoved && !leftHere && others.some(({ board }) => hint.has(board))) continue;
    const named = [
      ...moved.map((m) => `${movedAwayMessage(m)} (id ${m.pointer.taskId})`),
      ...others.map(({ board, task }) => `"${task.title}" on "${board.name}" (id ${task.id})`),
    ];
    const [only] = moved;
    return {
      refused:
        named.length > 1
          ? `CONFLICT: ${ref} names ${named.length === 2 ? "two" : named.length} tasks: ${named.slice(0, -1).join("; ")}, ` +
            `and ${named.at(-1)}. Call again with the id of the one you mean.`
          : `NOT_FOUND: ${movedAwayMessage(only!)} Call again with its id, ${only!.pointer.taskId}.`,
    };
  }
  if (found.length > 0) {
    const common = readable.filter((b) => found.every(({ on }) => on.includes(b)));
    if (common.length === 0) {
      const where = found.map(({ ref, on }) => `${ref} is on ${quoted(on.map((b) => b.name))}`).join(", ");
      return refuse(
        "CONFLICT",
        `This call names tasks on different boards: ${where}.`,
        boards,
        "Make one call per board.",
      );
    }
    const active = common.filter((b) => !b.archived);
    // A number on an archived board too: a read means the one in use, but a write from an agent that still works on the
    // archived one would land on another task.
    const open = writes || active.length === 0 ? common : active;
    const settled = open.filter((b) => placed.has(b));
    const fits = settled.length > 0 ? settled : open.filter((b) => around.has(b));
    const left = open.length > 1 && fits.length > 0 ? fits : open;
    if (left.length === 1) {
      const [board] = left;
      if (placed.size > 0 && !placed.has(board!)) {
        return refuse(
          "CONFLICT",
          `The tasks this call names are on "${board!.name}", and the project it names is on ` +
            `${quoted([...placed].map((b) => b.name))}.`,
          boards,
          passBoard("Pass board to say which you mean."),
        );
      }
      const unsure = failed.length > 0 && writes && !around.has(board!) && found.some(({ ref }) => !isId(ref));
      if (!unsure) return { board: board!, byDefault: false };
      return refuse(
        "CONFLICT",
        `${found[0]!.ref} may also be on ${quoted(failed.map((b) => b.name))}, which couldn't be opened.`,
        boards,
        `${takesBoard ? "Pass board, or" : "Pass"} the id of the task on "${board!.name}" (${idOf(board!, found[0]!.ref)}).`,
      );
    }
    const { ref } = found.find(({ on }) => on.length > 1)!;
    const which = left.map((b) => {
      const task = b.ctx.services.tasks.summary(idOf(b, ref)!);
      return `"${task.title}" on "${b.name}"${b.archived ? " (archived, read-only)" : ""} (id ${task.id})`;
    });
    const label = taskLabel(left[0]!.ctx.services.tasks.summary(idOf(left[0]!, ref)!));
    return {
      refused:
        `CONFLICT: ${label} is a task on ${left.length} boards: ${which.join("; ")}. Call again with the id of the one ` +
        `you mean${takesBoard ? ", or with its board as board" : ""}.`,
    };
  }

  if (places.length > 0) {
    const active = [...placed].filter((b) => !b.archived);
    if (active.length === 1) return { board: active[0]!, byDefault: false };
    if (active.length > 1) {
      return refuse(
        "CONFLICT",
        `This project is on ${active.length} boards: ${quoted(active.map((b) => b.name))}.`,
        boards,
        passBoard("Pass board to say which you mean."),
      );
    }
    const [archived] = placed;
    if (archived) {
      if (!writes) return { board: archived, byDefault: false };
      return refuse(
        "CONFLICT",
        `This project is on "${archived.name}", which is archived, so nothing on it can be changed.`,
        boards,
        passBoard("To add it to another board, pass that one as board, after asking the user."),
      );
    }
    if (writes && failed.length > 0) {
      return refuse(
        "CONFLICT",
        `No board knows this project, but it may be on ${quoted(failed.map((b) => b.name))}, which couldn't be opened.`,
        boards,
        passBoard("Pass board to say where it belongs."),
      );
    }
    return byDefault();
  }
  // Unknown tasks: the default board says so, in the words every board has for it.
  if (!writes || taskRefs(args).length > 0 || readable.filter((b) => !b.archived).length + failed.length === 1) {
    return byDefault();
  }
  if (onMachine && NAMELESS_TOOLS.has(name)) return byDefault();
  return refuse(
    "VALIDATION",
    "Nothing in this call says which board it is for.",
    boards,
    passBoard("Pass board; ask the user if you don't know."),
  );
}

/**
 * The board of a call an agent on the machine `machineId` made (`chooseBoard`, asked over its connection): by the rules
 * above, for a board that runs, as the machine reaches no other. `matched` are the boards that run whose store on the
 * machine has what the call names. `line` is what the answer ends with, while there are several.
 */
export function chooseBoardForMachine(
  boards: Boards,
  machineId: string,
  { tool, board: wanted, takesBoard = false, tasks, place }: ChooseBoardParams,
  matched: readonly string[],
): { boardId: string; line?: string } | Refused {
  const chosen = (id: string, byDefault: boolean) => {
    const summary = boards.all().find((b) => b.id === id)!;
    return {
      boardId: id,
      ...(hasSeveral(boards) ? { line: boardLine(boards, summary, byDefault, { onMachine: true }) } : {}),
    };
  };
  // A folder of the user's on this machine says more than the repository it is a checkout of, which boards may share. A
  // task the call names says more than either, and may be another board's.
  if (!wanted?.trim() && tasks.length === 0 && matched.length === 1) return chosen(matched[0]!, false);
  const { folder, projectId } = place;
  const repository = folder?.origin ?? place.repository;
  const onMachine: ProjectRef = {
    ...(projectId ? { projectId } : {}),
    ...(folder ? { workspacePath: folder.path, machineId } : {}),
    ...(repository ? { repository } : {}),
  };
  const choice = chooseBoard(boards, { name: tool, args: { board: wanted, tasks } }, { onMachine, takesBoard });
  if ("refused" in choice) return choice;
  const { board, byDefault } = choice;
  if (board.archived) {
    const { moved } = boards.all().find((b) => b.id === board.id)!;
    return refuse(
      "CONFLICT",
      `This call is for "${board.name}", which is ${archivedAs({ moved })}, so no agent on a machine can use it.`,
      boards,
      takesBoard ? "Pass board only if you mean another one; ask the user if you don't know." : NAME_ONE,
    );
  }
  // No board knows the project by its repository or folder, but several have it on this machine.
  if (byDefault && matched.length > 1) {
    const names = boards.all().filter((b) => matched.includes(b.id));
    return refuse(
      "CONFLICT",
      `${names.length} boards use this project on this machine: ${quoted(names.map((b) => b.name))}.`,
      boards,
      takesBoard ? "Pass board to say which you mean." : NAME_ONE,
    );
  }
  return chosen(board.id, byDefault);
}

const isId = (ref: string): boolean => ref.length === 36;

const answer = (id: unknown, text: string): Response =>
  Response.json({ jsonrpc: "2.0", id: id ?? null, result: { content: [{ type: "text", text }], isError: true } });

/** Whether `request` came to the server's own address, so that what it is for has to be found out. */
const namesNoBoard = (request: Request): boolean => splitBoardPath(new URL(request.url).pathname).board === null;

/** More boards than one, whatever state they are in: until then, nothing an agent sees has boards in it. */
export const hasSeveral = (boards: Boards): boolean => boards.all().length > 1;
const hasBoards = (ctx: Pick<AppContext, "server">): boolean =>
  ctx.server !== undefined && hasSeveral(ctx.server.boards);

/** The answer to a call on this board's `/mcp` that another board gives. Null to run it here. */
export async function routeCall(ctx: AppContext, request: Request, env: unknown): Promise<Response | null> {
  const { server } = ctx;
  const open = namesNoBoard(request) && !routed.has(request);
  const parsed = server ? await toolCallOf(request) : null;
  const [wanted] = parsed && parsed !== "batch" ? strings(parsed.args.board) : [];
  if (!server || !parsed) return null;
  if (!open || !hasBoards(ctx)) {
    if (parsed === "batch" || !wanted?.trim() || routed.has(request)) return null;
    // This address is one board's, or the server has only one: another one's name must not end up here.
    const named = findBoard(server.boards, wanted);
    if (named && "refused" in named) return answer(parsed.id, named.refused);
    if (named?.id === server.boardId) return null;
    return answer(
      parsed.id,
      named
        ? `CONFLICT: This connection is for the board "${server.name()}" alone, so it can't reach "${named.name}".`
        : `NOT_FOUND: There is no board "${wanted.trim()}" here. This is the board "${server.name()}".`,
    );
  }
  if (parsed === "batch") {
    return Response.json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Send one tool call at a time: each may be for another board." },
    });
  }
  // About the boards themselves, so any of them answers.
  if (parsed.name === LIST_BOARDS) return null;
  const choice = chooseBoard(server.boards, parsed, { strict: isConnector() });
  if ("refused" in choice) return answer(parsed.id, choice.refused);
  const { board, byDefault } = choice;
  if (board.id === server.boardId) {
    routed.set(request, { byDefault });
    return null;
  }
  // To its own address, with the caller's credential: that board's guard looks at it as at any other call.
  const to = new URL(request.url);
  to.pathname = `${boardBasePath(board.id)}${to.pathname}`;
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const passed = new Request(to, { method: "POST", headers, body: parsed.text });
  routed.set(passed, { byDefault });
  return board.fetch(passed, env);
}

export const LIST_BOARDS = "list_boards";

/**
 * Refuses every tool registered on `server` after this call that may change something, while the board is archived. Before
 * the tool starts: some act on GitHub or T3 Code first, and the database would refuse only what they write after.
 */
export function guardArchivedBoard(server: McpServer, ctx: AppContext): void {
  const refused = ctx.server?.readOnly() ?? null;
  if (refused === null) return;
  const answerRefused = (): Promise<CallToolResult> =>
    run(() => {
      throw new AppError("CONFLICT", refused);
    });
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, config: unknown, handler: unknown) =>
    register(name, config, READ_TOOLS.has(name) ? handler : answerRefused)) as typeof server.registerTool;
}

/** The last line of an answer while there are several boards: which one it is from. A machine reaches no archived one. */
function boardLine(
  boards: Boards,
  board: Pick<BoardSummary, "id" | "name">,
  byDefault: boolean,
  { onMachine = false } = {},
): string {
  const line = `Board: ${board.name}`;
  if (!byDefault) return line;
  const others = boards
    .all()
    .filter((b) => b.id !== board.id && !(onMachine && b.state === "archived"))
    .map((b) => `${b.name}${b.state === "archived" ? " (archived)" : ""}`);
  if (others.length === 0) return `${line} (the default)`;
  return `${line} (the default; pass board for another: ${others.join(", ")})`;
}

/** `result` with `line` after the last of its text. */
export function endedWith(result: CallToolResult, line: string): CallToolResult {
  const { content } = result;
  const last = content.findLastIndex((part) => part.type === "text");
  return {
    ...result,
    content: content.map((part, i) =>
      i === last && part.type === "text" ? { ...part, text: `${part.text}\n\n${line}` } : part,
    ),
  };
}

/** The argument every tool takes while there are several boards, on the server and on a machine alike. */
export const boardField = z
  .string()
  .optional()
  .describe(
    "The board this is about, by name or id, when the server has several. Usually leave it out: the board is found from " +
      "the task, folder, repository or project you pass. Pass it when a result says that wasn't enough, or when the " +
      "user names a board.",
  );

const listedLine = (board: ListedBoard, here: string): string =>
  [
    `- "${board.name}"  [id: ${board.id}]`,
    board.isDefault ? "default" : null,
    board.id === here && !board.isDefault ? "this one" : null,
    board.state === "archived" ? archivedAs(board) : null,
    board.state === "failed" ? `couldn't be opened: ${board.error}` : null,
    board.taskCount === null ? null : `${board.taskCount} task${board.taskCount === 1 ? "" : "s"}`,
  ]
    .filter((part) => part !== null)
    .join("  ·  ");

/** Whether a call that came in `request` may be for any of several boards: the address names none, and there are several. */
export const reachesSeveralBoards = (ctx: AppContext, request: Request): boolean =>
  hasBoards(ctx) && (routed.has(request) || namesNoBoard(request));

/**
 * Prepares an MCP server for a call that may be for any of several boards, before its tools are registered: each takes
 * `board`, and each answer ends with the board it is from. Only where
 * `reachesSeveralBoards`.
 */
export function withBoards(server: McpServer, ctx: AppContext, request: Request): void {
  const scope = ctx.server!;
  const how = routed.get(request);
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;

  register(
    LIST_BOARDS,
    {
      title: "List boards",
      description:
        "Lists the boards on this server by name and id, with the default one, the archived ones (read-only) and how many " +
        "tasks each has. Each board has its own projects and task numbers. You need it only when a result asks " +
        "you to pass board, or the user names a board. Boards are made, archived and deleted by the user, in Settings.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      run(() =>
        textResult(
          scope.boards
            .list()
            .map((b) => listedLine(b, scope.boardId))
            .join("\n"),
        ),
      ),
  );

  const here = () => ({ id: scope.boardId, name: scope.name() });
  const signed = (result: CallToolResult): CallToolResult =>
    endedWith(result, boardLine(scope.boards, here(), how?.byDefault ?? false));
  server.registerTool = ((
    name: string,
    config: { inputSchema?: z.ZodRawShape },
    handler: (...args: unknown[]) => CallToolResult | Promise<CallToolResult>,
  ) =>
    register(
      name,
      { ...config, inputSchema: { ...config.inputSchema, board: boardField } },
      async (...args: unknown[]) => signed(await handler(...args)),
    )) as typeof server.registerTool;
}

/**
 * Appended to the instructions for a connection that reaches several boards, `names` as `boardNames` has them.
 * `onMachine`: for an agent on a machine, whose runner has no `list_boards`, reaches no archived board, and has the
 * default board answer the tools that take no project.
 */
export const severalBoardsInstructions = (names: string, { onMachine = false } = {}): string =>
  `\n- This server has several boards: ${names}. Each has its own projects and task ` +
  "numbers, so #12 can be a different task on each. You have one connection for all of them, and each call goes to the " +
  "board that has the task, folder, repository or project it names: keep passing workspacePath (or repository), and a " +
  "task's uuid where you have it. A result ends with the board it is from; check it after you create something. A call " +
  "that could be about two boards, or says nothing of where it belongs, is refused with the boards listed: pass `board` " +
  "(a name or id) then, and ask the user when you don't know which. " +
  (onMachine
    ? "Two boards can have a project for the same folder: then pass `board` with every call that names the folder, or " +
      "the project's projectId from list_projects (called with that board) instead of workspacePath. A folder or " +
      "repository no board knows goes to the default board, and so do draft_automation and suggest_change without " +
      "`board`. An archived board can't be used from this machine. "
    : "A folder or repository no board knows goes to the default board. ") +
  "In a link such as <server>/b/my-work/?task=12, what follows /b/ is the board, by its name in an address or its id: " +
  `get_task(task: "12", board: "my-work"). ${onMachine ? "Only" : "list_boards lists them; only"} the user makes, archives or deletes one. ` +
  "The user can move a project or single tasks to another board, where tasks keep their uuids but may get new numbers: a number " +
  "from before then is answered with where the task is now and its uuid, so carry on with the uuid.";
