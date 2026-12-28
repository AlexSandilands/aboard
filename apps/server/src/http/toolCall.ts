// What a tool call on a server's `/mcp` names, read before the call runs: a runner that works for several boards picks
// the store it belongs to by it (fleet/runner/stores.ts), and a server of several boards the board (mcp/boardRouting.ts).

/** What a call names, for picking where it goes. */
export interface CallNames {
  /** Task references (`#42`, `E7`, a uuid). */
  tasks: readonly string[];
  /** Folders: a workspacePath, a session's cwd. */
  paths: readonly string[];
  projectIds: readonly string[];
}

type Args = Record<string, unknown>;

const strings = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];

/**
 * Every argument of any tool that names a task, whatever the task is to it. They are all on one board, so each says
 * whose the call is; one left out lets a number two boards have go to either.
 */
export const TASK_ARGUMENTS = [
  "task",
  "tasks",
  "epic",
  "byTask",
  "beforeTask",
  "afterTask",
  "blockedBy",
  "addBlockedBy",
  "removeBlockedBy",
] as const;

/** The tasks of a list that names each in an object, as approve_task's does: `[{ task, version }]`. */
const listedTasks = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap((one: { task?: unknown } | null) => strings(one?.task)) : [];

/** Every task a call's arguments name, once each. */
export const taskRefsOf = (args: Args): string[] => [
  ...new Set(TASK_ARGUMENTS.flatMap((name) => [...strings(args[name]), ...listedTasks(args[name])])),
];

/** The project a call's arguments name, each way they name it; empty for none. */
export function placeOf(args: Args): { projectId?: string; workspacePath?: string; repository?: string } {
  const [projectId] = strings(args.projectId);
  const [workspacePath] = strings(args.workspacePath);
  const [repository] = strings(args.repository);
  return {
    ...(projectId ? { projectId } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(repository ? { repository } : {}),
  };
}

/** What a tool call's arguments name: the tasks, folders and projects that tell whose it is. */
export function callNames(args: Args): CallNames {
  const session = args.agentSession as { cwd?: unknown } | undefined;
  return {
    tasks: taskRefsOf(args),
    paths: [...strings(args.workspacePath), ...strings(args.moveToWorkspacePath), ...strings(session?.cwd)],
    projectIds: [...strings(args.projectId), ...strings(args.moveToProjectId)],
  };
}

/** A tool call as it was sent. */
export interface ToolCall {
  id?: unknown;
  name: string;
  args: Args;
  /** The whole body, to pass on as it came. */
  text: string;
}

/** The tool call `request` is, read from a copy; "batch" for several in one, null for anything else. */
export async function toolCallOf(request: Request): Promise<ToolCall | "batch" | null> {
  const text = await request.clone().text();
  let call: JsonRpcCall | JsonRpcCall[];
  try {
    call = JSON.parse(text) as JsonRpcCall | JsonRpcCall[];
  } catch {
    return null;
  }
  if (Array.isArray(call)) return call.some((one) => one?.method === "tools/call") ? "batch" : null;
  if (!call || typeof call !== "object" || call.method !== "tools/call") return null;
  const args = call.params?.arguments;
  const named = typeof call.params?.name === "string" ? call.params.name : "";
  return {
    id: call.id,
    name: named,
    args: args && typeof args === "object" && !Array.isArray(args) ? (args as Args) : {},
    text,
  };
}

/** The id of the call `request` says its agent no longer waits for (`notifications/cancelled`); null for anything else. */
export async function cancelledCallOf(request: Request): Promise<unknown> {
  try {
    const sent = JSON.parse(await request.clone().text()) as JsonRpcCall | null;
    return sent?.method === "notifications/cancelled" ? (sent.params?.requestId ?? null) : null;
  } catch {
    return null;
  }
}

/** Whether `request` asks what the tools are or how to use them, which an agent does as it connects. */
export async function describesTools(request: Request): Promise<boolean> {
  try {
    const sent = JSON.parse(await request.clone().text()) as JsonRpcCall | JsonRpcCall[] | null;
    return [sent].flat().some((one) => one?.method === "initialize" || one?.method === "tools/list");
  } catch {
    return false;
  }
}

interface JsonRpcCall {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown; requestId?: unknown };
}

/**
 * Whether a browser sent it. A same-origin GET carries no `Origin`, but every browser sends the `Sec-Fetch-*` headers,
 * which a script or an agent's HTTP client doesn't.
 */
export const fromBrowser = (request: Request): boolean =>
  ["origin", "sec-fetch-site", "sec-fetch-dest"].some((name) => request.headers.has(name));
