import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

// What a headless run that asks before each tool call may do (docs/features/autopilot.md#the-permission-policy): the
// board answers every request a conversation driver sends it with judge(). Not tied to any one CLI: a driver turns
// its CLI's request into a ToolRequest, and its hook (if it has one) applies the same rules ahead of the call. Default
// deny: reads only under the run's folders, calls only to the run's own tools, and nothing else at all, every shell
// command and write included.

/** A tool call the agent asks to make, as the policy reads it. */
export interface ToolRequest {
  /** The tool's name, as the agent's CLI names it (`read_file`, `mcp_aboard-run_pr_diff`). */
  tool: string;
  /**
   * What kind of action it is: `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `other`, as the
   * Agent Client Protocol's ToolKind names them. Anything else, or none, is unknown.
   */
  kind: string | null;
  /** The files it touches, resolved (resolvePath): absolute, with `..` and symlinks gone. */
  paths: readonly string[];
}

/** What a run may do. */
export interface RunPolicy {
  /** Folders it may read anything under, resolved. Empty: it reads nothing. */
  readRoots: readonly string[];
  /**
   * The tools it may call, by the name its CLI gives them: the run's own tools, and the tools of the user's own MCP
   * servers its rules name. A `*` stands for any run of characters (`mcp_aboard-run_*` is all of the run's server's
   * tools).
   */
  tools: readonly string[];
  /** Tools refused whatever `tools` says: a ticket import's write-looking tools of the user's servers. */
  deniedTools?: readonly string[];
}

/** Whether the glob (`*` matches anything) matches the whole text. Claude Code's deny rules and Antigravity's policy share it. */
export function globMatches(glob: string, text: string): boolean {
  const escaped = glob.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${escaped.join(".*")}$`).test(text);
}

/** Whether a tool name is one of the policy's tools. */
export const namesTool = (tools: readonly string[], tool: string): boolean =>
  tools.some((t) => (t.includes("*") ? globMatches(t, tool) : t === tool));

/** Whether the policy refuses this tool by name, whatever else allows it. */
const deniesTool = (policy: RunPolicy, tool: string): boolean => namesTool(policy.deniedTools ?? [], tool);

export interface Verdict {
  allow: boolean;
  /** Why, in words an agent reads when it is refused. */
  reason: string;
}

/**
 * The policy for a run of this access: a read-only run (isolated or untrusted alike) reads under its folder and the
 * folders it was given, and calls its own tools; a no-tools run calls only the tools it was given (its result tool).
 */
export function runPolicy(input: {
  access: "read-only" | "none";
  cwd: string;
  readDirs: readonly string[];
  tools: readonly string[];
  deniedTools?: readonly string[];
}): RunPolicy {
  return {
    readRoots: input.access === "none" ? [] : [input.cwd, ...input.readDirs].map(resolvePath),
    tools: [...input.tools],
    ...(input.deniedTools?.length ? { deniedTools: [...input.deniedTools] } : {}),
  };
}

/** Whether `path` is `root` or inside it. Both resolved. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * A path made absolute and real: `..` and symlinks resolved. A path that doesn't exist yet resolves its nearest
 * existing folder, so a link in it still can't lead outside.
 */
export function resolvePath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(resolvePath(parent), basename(absolute));
  }
}

/** Decides one request. Pure: paths come resolved. */
export function judge(policy: RunPolicy, request: ToolRequest): Verdict {
  if (deniesTool(policy, request.tool))
    return { allow: false, reason: `${request.tool} may change something, so this run can't call it` };
  // A run tool is an MCP call, which no agent files under a kind that acts on files or runs a command: one that does
  // is judged by its kind, whatever it is named.
  if ((request.kind === "other" || request.kind === null) && namesTool(policy.tools, request.tool)) {
    return { allow: true, reason: "one of this run's own tools" };
  }
  if (request.kind === "read") {
    if (request.paths.length === 0) return { allow: false, reason: "a read that names no file is refused" };
    if (policy.readRoots.length === 0) return { allow: false, reason: "this run reads no files" };
    const outside = request.paths.find((p) => !policy.readRoots.some((root) => isInside(root, p)));
    return outside
      ? { allow: false, reason: `${outside} is outside the folders this run may read` }
      : { allow: true, reason: "a read inside the run's folders" };
  }
  if (request.kind === "execute") return { allow: false, reason: "this run runs no commands" };
  if (request.kind === "edit" || request.kind === "delete" || request.kind === "move") {
    return { allow: false, reason: "this run changes no files" };
  }
  return { allow: false, reason: `${request.tool} isn't one of this run's tools` };
}

/** A call as an agent's PreToolUse hook gets it: the tool's name and its arguments. */
export interface HookCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * The hook's answer to a call, before the agent makes it: null lets it go on (to the permission request, which
 * judge() answers), a reason refuses it. The run's own tools go on; a read goes on only for an absolute path inside the
 * run's folders, resolved; anything else is refused, the tools that never ask for permission included.
 */
export function hookVerdict(
  policy: RunPolicy,
  readTools: Readonly<Record<string, string>>,
  call: HookCall,
): string | null {
  const { name } = call;
  if (name && deniesTool(policy, name)) return `${name} may change something, so this run can't call it`;
  if (name && namesTool(policy.tools, name)) return null;
  if (name && Object.hasOwn(readTools, name)) {
    const path = call.args[readTools[name]!];
    if (policy.readRoots.length === 0) return "this run reads no files";
    if (typeof path !== "string" || !isAbsolute(path)) return "give the file's absolute path";
    const real = resolvePath(path);
    return policy.readRoots.some((root) => isInside(root, real))
      ? null
      : `${path} is outside the folders this run may read`;
  }
  return `${name || "this tool"} is turned off in this run`;
}

/** A short line naming the refusals of a run, by tool, or null when there were none: for the run's detail. */
export function refusalsLine(label: string, refused: ReadonlyMap<string, number>): string | null {
  if (refused.size === 0) return null;
  const total = [...refused.values()].reduce((a, b) => a + b, 0);
  const each = [...refused].map(([tool, n]) => (n > 1 ? `${tool} ×${n}` : tool)).join(", ");
  return `${label} was refused ${total} tool call${total === 1 ? "" : "s"} its run doesn't allow: ${each}.`;
}
