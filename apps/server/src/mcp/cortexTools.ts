import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { needsRunner } from "../errors.ts";
import { run } from "./shared.ts";

// The tools of a cloud server (docs/features/cortex.md). They are a board's, acting on its own tasks. What differs is
// that nothing here can read or start anything on the computer the agent runs on.

/** Appended to the instructions in the cortex role: agents know a board on their own computer. */
export const CORTEX_INSTRUCTIONS =
  "\n- This board runs in the cloud, not on the computer you run on, so it can't read your folders. Identify the " +
  "project with `repository`, the address of its git remote (`git remote get-url origin`, or " +
  '"github.com/owner/repo"), wherever a tool says to pass workspacePath: a workspacePath alone is refused. Each ' +
  "repository is one project here. A folder with no git remote is a project of its own, known by the machine it is " +
  "on and the folder: its tasks run on that machine only, and you name it with workspacePath only through the board's " +
  "server on that machine, which passes calls on to this one, or by projectId.\n" +
  "- This board runs nothing itself: every task runs on one of the user's machines, the one set on the task, its epic " +
  "or its project, and nowhere else. A task with none stays in Planned. Set to Any machine, the board picks a ready " +
  "machine with room as the task starts, and get_task says which and why. When a result says a task has no " +
  "machine, ask the user which one it should run on, or whether the board should pick (Any machine), and set it with " +
  'update_task(machine: "<name>" or "any"); never choose for them, even when only one is connected. The machine can ' +
  "change until the task starts.\n" +
  "- Nothing starts on a task here until the user has approved it. A task they create on the board is approved; any other, " +
  'yours included, says "Approval: needed" until they start a thread on it from its hand-off menu on the board, or tell their connector yes. Create ' +
  'tasks freely, and pass cameFrom: "email" for one made from an email. Until an approved task starts, a change to its ' +
  "title, description, plan, project or machine by anyone but the user cancels the approval, so don't make one they " +
  "haven't asked for. What answers NEEDS_APPROVAL waits for the user: tell them, and don't start the work another way.\n" +
  "- Custom automations work differently here than on a board at home: draft_automation saves a new one switched off, with no " +
  "draft and no import page, and it runs nothing until the user says yes to it on its page or to their connector. A change " +
  "to one waits beside it in the same way. get_automation reads them. They run on the user's machines.\n" +
  "- This server reaches GitHub through a GitHub App of its own, which the user connects in Settings: pull requests " +
  "show its reading, and merge_task_pr merges as the app, a task one of the user's machines holds as well. When a " +
  "result says the app isn't installed on a repository, tell the user to install it from Settings, under GitHub; " +
  "don't work around it. An epic's integration branch is made on GitHub with the app too, once it is connected.\n" +
  "- What needs the user's computer answers NEEDS_RUNNER: starting or messaging threads, reading session " +
  "transcripts, importing a ticket by its key, and update_step's " +
  "`images`, which are paths this server can't read: put a UI change's screenshots in the PR instead. Don't retry " +
  "it; carry on without it. Don't " +
  "link your own session or thread, even where a prompt asks you to.\n" +
  "- Local review runs where the task runs: on one of the user's machines. Moving a task that runs on one to review " +
  "opens a round as on any board, and start_review works for it; one that runs on no machine answers NEEDS_RUNNER, " +
  "so link the PR first.";

/** Tools that only ever act on the user's computer, with what each does. The rest refuse where they reach it. */
const REFUSED_TOOLS: ReadonlyMap<string, string> = new Map([
  ["start_task_thread", "Starting a T3 Code thread"],
  ["message_task_thread", "Messaging a T3 Code thread"],
  ["get_session_transcript", "Reading a session's transcript"],
]);

/**
 * Wraps every tool registered on `server` after this call, for a cloud server: the refused ones answer before their
 * own checks, which would blame T3 Code for not running or the task for having no session.
 */
export function guardCortexTools(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, config: unknown, handler: unknown) => {
    const feature = REFUSED_TOOLS.get(name);
    const refuse = (): Promise<CallToolResult> =>
      run(() => {
        throw needsRunner(feature!);
      });
    return register(name, config, feature ? refuse : handler);
  }) as typeof server.registerTool;
}
