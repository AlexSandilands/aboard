import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

// What a headless run that asks before each tool call may do (docs/features/autopilot.md#the-permission-policy): the
// board answers every request a conversation driver sends it with judge(). Not tied to any one CLI: a driver turns
// its CLI's request into a ToolRequest (requestOf, by its CallShape), and its hook (if it has one) applies the same
// rules ahead of the call. A read-only or no-tools run is default deny: reads only under the run's folders, calls only
// to the run's own tools, and nothing else at all, every shell command and write included. An edit run is default
// allow, as a Claude Code edit run is: files, commands, subagents and the web, with the refusals of editRefusal (merging,
// skipping the push guard, MCP tools it wasn't given, the CLI's tools that reach outside the run).

/** The name a driver gives a call whose agent names no tool: refused whatever the run. */
export const UNNAMED_TOOL = "an unnamed tool";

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
  /** The command line, for a tool that runs one (CallShape.commandTools). */
  command?: string | null;
}

/**
 * How one CLI's tools carry what the policy reads, so a call reads the same in a permission request and in the hook:
 * which tools read one file, which run a command, and the tool that calls another server's tool by name.
 */
export interface CallShape {
  /** Tools that read one file, and the argument naming it. */
  readTools: Readonly<Record<string, string>>;
  /** Tools that run a shell command, and the argument holding the command line. */
  commandTools?: Readonly<Record<string, string>>;
  /**
   * A tool that calls a tool of any MCP server by name (agy's `call_mcp_tool`, how it reaches servers it loads lazily):
   * its arguments naming the server and the tool. The call is judged as that tool, named by `toolName`.
   */
  mcpProxy?: { tool: string; server: string; name: string; toolName: (server: string, tool: string) => string };
  /** Whether a name is an MCP server's tool (`mcp_<server>_<tool>`), not one of the CLI's own. */
  isMcpTool?: (tool: string) => boolean;
}

/** A call as the policy reads it, from the tool's name, its arguments, and (from a permission request) kind and paths. */
export function requestOf(
  shape: CallShape,
  call: { name: string | null; args: unknown; kind?: string | null; paths?: readonly string[] },
): ToolRequest {
  const args = call.args && typeof call.args === "object" ? (call.args as Record<string, unknown>) : {};
  const name = call.name || UNNAMED_TOOL;
  const proxy = shape.mcpProxy;
  if (proxy && name === proxy.tool) {
    const server = args[proxy.server];
    const tool = args[proxy.name];
    // A proxied call that doesn't say what it calls is judged as the proxy itself, which no run names.
    if (typeof server === "string" && server && typeof tool === "string" && tool) {
      return { tool: proxy.toolName(server, tool), kind: "other", paths: [] };
    }
  }
  const commandArg = shape.commandTools?.[name];
  const command = commandArg !== undefined && typeof args[commandArg] === "string" ? args[commandArg] : null;
  return {
    tool: name,
    kind: call.kind ?? null,
    paths: call.paths ?? [],
    ...(commandArg !== undefined ? { command } : {}),
  };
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
  /** An edit run's rules (editRefusal); absent for a read-only or no-tools run. */
  edit?: EditRules;
}

/** What an edit run refuses beyond `deniedTools`, given the CLI's tools. */
export interface EditRules {
  /** The CLI's own tools turned off, each with why (agy's `schedule`, which would hold the turn open). */
  offTools: Readonly<Record<string, string>>;
  /** Whether a name is an MCP server's tool: one the run wasn't given is refused. */
  isMcpTool: (tool: string) => boolean;
  /**
   * The CLI's tool that calls another server's tool by name (CallShape.mcpProxy). A call requestOf resolves is judged
   * as the tool it calls; one that reaches the policy under the proxy's own name didn't say what it calls, so it is
   * refused rather than let through as one of the CLI's own tools.
   */
  mcpProxy?: string;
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

const deniedReason = (tool: string): string => `${tool} may change something, so this run can't call it`;

/** Why a call still under the proxy's own name (requestOf couldn't tell what it calls) is refused. */
const unnamedProxyCall = (proxy: string): string =>
  `a ${proxy} that doesn't name the server and tool it calls is refused`;

export interface Verdict {
  allow: boolean;
  /** Why, in words an agent reads when it is refused. */
  reason: string;
}

/**
 * The policy for a run of this access: a read-only run (isolated or untrusted alike) reads under its folder and the
 * folders it was given, and calls its own tools; a no-tools run calls only the tools it was given (its result tool); an
 * edit run does what it likes but what editRefusal refuses, its MCP calls held to the tools it was given.
 */
export function runPolicy(input: {
  access: "edit" | "read-only" | "none";
  cwd: string;
  readDirs: readonly string[];
  tools: readonly string[];
  deniedTools?: readonly string[];
  /** For an edit run: the CLI's tools turned off and how it names MCP tools. */
  edit?: EditRules;
}): RunPolicy {
  if (input.access === "edit" && !input.edit) throw new Error("an edit run's policy needs its edit rules");
  return {
    readRoots: input.access === "none" ? [] : [input.cwd, ...input.readDirs].map(resolvePath),
    tools: [...input.tools],
    ...(input.deniedTools?.length ? { deniedTools: [...input.deniedTools] } : {}),
    ...(input.access === "edit" ? { edit: input.edit } : {}),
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
  if (deniesTool(policy, request.tool)) return { allow: false, reason: deniedReason(request.tool) };
  if (policy.edit) {
    const refusal = editRefusal(policy, policy.edit, request);
    return refusal ? { allow: false, reason: refusal } : { allow: true, reason: "an edit run may" };
  }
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
 * Why an edit run refuses a call, or null. Everything goes but a call to a tool the CLI has turned off, an MCP tool the
 * run wasn't given (the board's, its run tools and the user's tools its rules name are), a call that names no tool,
 * and a command refusedCommand refuses.
 */
function editRefusal(policy: RunPolicy, rules: EditRules, request: ToolRequest): string | null {
  const { tool } = request;
  if (tool === UNNAMED_TOOL || !tool) return "a call that names no tool is refused";
  if (Object.hasOwn(rules.offTools, tool)) return rules.offTools[tool]!;
  if (rules.mcpProxy && tool === rules.mcpProxy) return unnamedProxyCall(tool);
  // By name only, whatever kind the agent files it under: every kind goes in an edit run, so a kind would let any
  // server's tool through.
  if (rules.isMcpTool(tool)) {
    return namesTool(policy.tools, tool) ? null : `${tool} isn't one of the MCP tools this run may use`;
  }
  return request.command ? refusedCommand(request.command) : null;
}

/**
 * The hook's answer to a call, before the agent makes it: null lets it go on (to the permission request, which
 * judge() answers), a reason refuses it. In a read-only or no-tools run the run's own tools go on, called by name or
 * through the CLI's proxy (CallShape.mcpProxy, judged as the tool it calls); a read goes on only for an absolute path
 * inside the run's folders, resolved; anything else is refused, the tools that never ask for permission included. In an
 * edit run the hook refuses what judge() would, so the turn carries on (a refused permission request ends it).
 */
export function hookVerdict(policy: RunPolicy, shape: CallShape, call: HookCall): string | null {
  const request = requestOf(shape, call);
  if (policy.edit) {
    const verdict = judge(policy, request);
    return verdict.allow ? null : verdict.reason;
  }
  // A proxied call goes by the tool it calls, which is what the policy names, allowed or denied.
  const name = call.name && request.tool;
  if (name && deniesTool(policy, name)) return deniedReason(name);
  if (name && name === shape.mcpProxy?.tool) return unnamedProxyCall(name);
  const { readTools } = shape;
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

/**
 * Why an edit run refuses a shell command, or null: merging a pull request (`gh pr merge`, a `gh api` call that
 * mentions merging, as Claude Code's `gh api *merge*` rule) and a push that skips the push guard's pre-push hook
 * (`--no-verify`, or `-c core.hooksPath=…`). Every command of the line is checked (`&&`, `||`, `;`, `|`, `&`, new
 * lines, `$(…)` and backticks, `sh -c '…'`), past `VAR=value`, `sudo`, `env` and the like; quoted text and heredocs
 * are arguments, not commands. A guard rail, as Claude Code's deny rules are: a command that builds its own (`eval`)
 * gets past it, and force, delete and default-branch pushes are the push guard's (docs/features/autopilot.md#the-push-guard).
 */
export function refusedCommand(line: string, depth = 0): string | null {
  for (const words of shellCommands(line)) {
    const refusal = refusedWords(words, depth);
    if (refusal) return refusal;
  }
  return null;
}

/** Words that run the next word as the command. */
const WRAPPERS = new Set(["sudo", "env", "command", "exec", "nohup", "time", "nice", "xargs", "builtin"]);

/** git's options before its subcommand that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
]);

const commandName = (word: string): string => (word.split(/[\\/]/).pop() ?? word).replace(/\.exe$/i, "").toLowerCase();

function refusedWords(all: readonly string[], depth: number): string | null {
  let words = all;
  // Assignments and wrappers ahead of the command (`GH_TOKEN=x sudo -E gh …`), their own options included.
  while (words.length > 0) {
    const head = words[0]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) words = words.slice(1);
    else if (WRAPPERS.has(commandName(head))) {
      words = words.slice(1);
      while (words[0]?.startsWith("-") || (words[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
        words = words.slice(1);
      }
    } else break;
  }
  if (words.length === 0) return null;
  const name = commandName(words[0]!);
  const args = words.slice(1);
  if (["sh", "bash", "zsh", "dash", "ksh", "fish"].includes(name) && depth < 3) {
    const c = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
    const script = c >= 0 ? args[c + 1] : undefined;
    return script ? refusedCommand(script, depth + 1) : null;
  }
  if (name === "gh") {
    // Its words past the options, `--repo` and `-R` taking the next word as their value.
    const [sub, action] = args.filter((a, i) => !a.startsWith("-") && !["-R", "--repo"].includes(args[i - 1] ?? ""));
    if (sub === "pr" && action === "merge") return "this run may not merge a pull request (gh pr merge)";
    if (sub === "api" && args.some((a) => /merge/i.test(a))) {
      return "this run may not merge a pull request (a gh api call that merges)";
    }
    return null;
  }
  if (name === "git") {
    let i = 0;
    let skipsHooks = false;
    while (i < args.length && args[i]!.startsWith("-")) {
      const option = args[i]!;
      const value = GIT_VALUE_OPTIONS.has(option) ? args[i + 1] : option.startsWith("-c") ? option.slice(2) : null;
      if (/^core\.hookspath=/i.test(value ?? "")) skipsHooks = true;
      i += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
    }
    if (args[i] !== "push") return null;
    if (skipsHooks || args.slice(i + 1).some((a) => a === "--no-verify")) {
      return "this run may not push past the push guard (--no-verify, core.hooksPath)";
    }
  }
  return null;
}

/**
 * The commands of a shell line, each as its words, quotes removed. Splits on `;`, `&`, `|`, `&&`, `||`, new lines and
 * parentheses; `$(…)` and backticks start a command of their own, inside double quotes too. A heredoc's body is skipped.
 * Not a shell: good enough to find what a line runs, not to run it.
 */
export function shellCommands(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  let quote: "'" | '"' | null = null;
  /** Heredoc delimiters waiting for the end of the line, and whether each strips leading tabs (`<<-`). */
  const heredocs: Array<{ end: string; strip: boolean }> = [];
  let pendingHeredoc: { strip: boolean } | null = null;
  /** The command substitutions open, innermost last: what closes each, and the quote it opened in. */
  const substitutions: Array<{ close: ")" | "`"; quote: '"' | null; words: string[]; word: string | null }> = [];
  const endWord = () => {
    if (word === null) return;
    if (pendingHeredoc) {
      heredocs.push({ end: word, strip: pendingHeredoc.strip });
      pendingHeredoc = null;
    } else words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word = (word ?? "") + ch;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      if (line[i + 1] === "\n") {
        i++;
        continue;
      }
      word = (word ?? "") + line[++i];
      continue;
    }
    const closes = substitutions.at(-1)?.close;
    if ((ch === "$" && line[i + 1] === "(") || (ch === "`" && closes !== "`")) {
      // A command substitution runs a command of its own, quoted or not; the outer command and its word resume once
      // it closes.
      substitutions.push({ close: ch === "$" ? ")" : "`", quote, words, word });
      words = [];
      word = null;
      quote = null;
      if (ch === "$") i++;
      continue;
    }
    if (ch === closes && quote === null) {
      endCommand();
      ({ quote, words, word } = substitutions.pop()!);
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else word = (word ?? "") + ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
      continue;
    }
    if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
      endWord();
      const strip = line[i + 2] === "-";
      i += strip ? 2 : 1;
      pendingHeredoc = { strip };
      continue;
    }
    if (ch === "\n") {
      endCommand();
      // The heredocs opened on this line: their bodies are text, up to each delimiter's own line.
      for (const doc of heredocs.splice(0)) {
        while (i + 1 < line.length) {
          const next = line.indexOf("\n", i + 1);
          const body = line.slice(i + 1, next === -1 ? line.length : next);
          i = next === -1 ? line.length : next;
          if ((doc.strip ? body.replace(/^\t+/, "") : body) === doc.end) break;
        }
      }
      continue;
    }
    if (";&|()".includes(ch)) {
      endCommand();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      continue;
    }
    word = (word ?? "") + ch;
  }
  endCommand();
  return commands;
}
