import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hookVerdict,
  judge,
  refusedCommand,
  refusalsLine,
  requestOf,
  resolvePath,
  runPolicy,
  shellCommands,
  type CallShape,
  type ToolRequest,
} from "./runPolicy.ts";

describe("the run permission policy", () => {
  let base = "";
  let repo = "";
  let shots = "";
  let outside = "";

  beforeAll(() => {
    base = resolvePath(mkdtempSync(join(tmpdir(), "run-policy-")));
    repo = join(base, "repo");
    shots = join(base, "shots");
    outside = join(base, "outside");
    for (const dir of [repo, shots, outside, join(repo, "src")]) mkdirSync(dir);
    writeFileSync(join(outside, "secret.txt"), "x");
    symlinkSync(outside, join(repo, "link-out"));
    // A sibling whose name starts like the checkout's isn't inside it.
    mkdirSync(join(base, "repo-evil"));
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  const RUN = "mcp_aboard-run_";
  const req = (tool: string, kind: string | null, ...paths: string[]): ToolRequest => ({
    tool,
    kind,
    paths: paths.map(resolvePath),
  });

  it("judges each kind of request for each kind of run", () => {
    const readOnly = runPolicy({ access: "read-only", cwd: repo, readDirs: [shots], tools: [`${RUN}*`] });
    const none = runPolicy({ access: "none", cwd: repo, readDirs: [shots], tools: [`${RUN}submit_result`] });
    const table: Array<[string, ToolRequest, boolean, boolean]> = [
      // [what, request, read-only allows, no-tools allows]
      ["a read in the checkout", req("read_file", "read", join(repo, "src", "a.ts")), true, false],
      ["a read of the checkout itself", req("read_file", "read", repo), true, false],
      ["a read in a readDir", req("read_file", "read", join(shots, "a.png")), true, false],
      ["a read outside", req("read_file", "read", join(outside, "secret.txt")), false, false],
      ["a read through ..", req("read_file", "read", join(repo, "..", "outside", "secret.txt")), false, false],
      ["a read through a link out", req("read_file", "read", join(repo, "link-out", "secret.txt")), false, false],
      [
        "a read of a sibling with the same prefix",
        req("read_file", "read", join(base, "repo-evil", "x")),
        false,
        false,
      ],
      [
        "a read naming two files, one outside",
        req("read_file", "read", join(repo, "a"), join(outside, "b")),
        false,
        false,
      ],
      ["a read naming no file", req("read_file", "read"), false, false],
      ["a write in the checkout", req("write_file", "edit", join(repo, "a.txt")), false, false],
      ["a delete", req("rm", "delete", join(repo, "a.txt")), false, false],
      ["a move", req("mv", "move", join(repo, "a.txt")), false, false],
      ["a command", req("run_command", "execute"), false, false],
      ["a web search", req("search_web", "search"), false, false],
      ["a fetch", req("read_url", "fetch"), false, false],
      ["an unknown kind", req("mystery", "switch_mode"), false, false],
      ["no kind at all", req("mystery", null), false, false],
      ["a run tool", req(`${RUN}pr_diff`, "other"), true, false],
      ["the result tool", req(`${RUN}submit_result`, "other"), true, true],
      ["another server's tool", req("mcp_github_create_issue", "other"), false, false],
      ["a run tool's name on a command", req(`${RUN}git_diff`, "execute"), false, false],
      ["a run tool's name on a write", req(`${RUN}submit_result`, "edit", join(repo, "a")), false, false],
      ["a run tool's name on a read outside", req(`${RUN}x`, "read", join(outside, "secret.txt")), false, false],
      ["a call with no name", req("an unnamed tool", "other"), false, false],
    ];
    for (const [what, request, readOnlyAllows, noneAllows] of table) {
      expect(judge(readOnly, request).allow, `read-only: ${what}`).toBe(readOnlyAllows);
      expect(judge(none, request).allow, `no tools: ${what}`).toBe(noneAllows);
    }
  });

  it("says why it refused", () => {
    const policy = runPolicy({ access: "read-only", cwd: repo, readDirs: [], tools: [] });
    expect(judge(policy, req("run_command", "execute")).reason).toBe("this run runs no commands");
    expect(judge(policy, req("read_file", "read", join(outside, "s"))).reason).toContain("outside the folders");
  });

  it("answers the hook ahead of the call: own tools and reads inside go on, the rest is refused", () => {
    const policy = runPolicy({ access: "read-only", cwd: repo, readDirs: [shots], tools: [`${RUN}*`] });
    const verdict = (name: string, args: Record<string, unknown> = {}) =>
      hookVerdict(policy, { readTools: { read_file: "Path" } }, { name, args });
    expect(verdict(`${RUN}git_diff`)).toBeNull();
    expect(verdict("read_file", { Path: join(repo, "src", "a.ts") })).toBeNull();
    expect(verdict("read_file", { Path: join(shots, "s.png") })).toBeNull();
    expect(verdict("read_file", { Path: join(repo, "link-out", "secret.txt") })).toBe(
      `${join(repo, "link-out", "secret.txt")} is outside the folders this run may read`,
    );
    expect(verdict("read_file", { Path: join(base, "repo-evil", "x") })).toMatch(/is outside the folders/);
    expect(verdict("read_file", { Path: "src/a.ts" })).toBe("give the file's absolute path");
    expect(verdict("read_file")).toBe("give the file's absolute path");
    expect(verdict("search_web")).toBe("search_web is turned off in this run");
    expect(verdict("")).toBe("this tool is turned off in this run");
    const none = runPolicy({ access: "none", cwd: repo, readDirs: [], tools: [`${RUN}submit_result`] });
    expect(
      hookVerdict(none, { readTools: { read_file: "Path" } }, { name: "read_file", args: { Path: join(repo, "a") } }),
    ).toBe("this run reads no files");
    expect(hookVerdict(none, { readTools: {} }, { name: `${RUN}git_diff`, args: {} })).toBe(
      `${RUN}git_diff is turned off in this run`,
    );
  });

  // agy's shape, as the Antigravity profile gives it.
  const AGY: CallShape = {
    readTools: { read_file: "Path" },
    commandTools: { run_command: "CommandLine" },
    mcpProxy: {
      tool: "call_mcp_tool",
      server: "ServerName",
      name: "ToolName",
      toolName: (server, tool) => `mcp_${server}_${tool}`,
    },
    isMcpTool: (tool) => tool.startsWith("mcp_"),
  };
  const editPolicy = () =>
    runPolicy({
      access: "edit",
      cwd: repo,
      readDirs: [],
      tools: [`${RUN}*`, "mcp_aboard_*", "mcp_linear_get_issue"],
      deniedTools: ["mcp_linear_delete_issue"],
      edit: {
        offTools: { schedule: "timers are turned off in this run", send_message: "messages are turned off" },
        isMcpTool: (tool) => tool.startsWith("mcp_"),
        mcpProxy: "call_mcp_tool",
      },
    });

  it("lets an edit run work anywhere, but refuses what it may not do", () => {
    const policy = editPolicy();
    const command = (line: string): ToolRequest => ({ tool: "run_command", kind: "execute", paths: [], command: line });
    const table: Array<[string, ToolRequest, boolean]> = [
      ["a write in the checkout", req("write_file", "edit", join(repo, "a.txt")), true],
      ["a write outside", req("write_file", "edit", join(outside, "a.txt")), true],
      ["a read outside", req("read_file", "read", join(outside, "secret.txt")), true],
      ["a delete", req("rm", "delete", join(repo, "a.txt")), true],
      ["a web search", req("search_web", null), true],
      ["a subagent", req("invoke_subagent", null), true],
      ["a command", command("pnpm test && git commit -am wip && git push -u origin HEAD"), true],
      ["a command with no command line", req("run_command", "execute"), true],
      ["a run tool", req(`${RUN}submit_result`, "other"), true],
      ["the board's tool", req("mcp_aboard_update_step", "other"), true],
      ["a named tool of the user's", req("mcp_linear_get_issue", "other"), true],
      ["another tool of that server", req("mcp_linear_create_issue", "other"), false],
      ["a denied tool of that server", req("mcp_linear_delete_issue", "other"), false],
      ["a server it wasn't given", req("mcp_github_create_issue", "other"), false],
      // Every kind goes in an edit run, so an MCP tool is judged by name whatever kind it is filed under.
      ["a server it wasn't given, filed as an edit", req("mcp_github_x", "edit", join(repo, "a")), false],
      ["a server it wasn't given, filed as a read", req("mcp_github_x", "read", join(repo, "a")), false],
      ["a proxied call that doesn't say what it calls", req("call_mcp_tool", "execute"), false],
      ["a tool turned off", req("schedule", null), false],
      ["a call with no name", req("an unnamed tool", "other"), false],
      ["a merge", command("gh pr merge 12 --squash"), false],
      ["a merge through the API", command("gh api -X PUT repos/o/r/pulls/12/merge"), false],
      ["a push past the guard", command("git push --no-verify origin HEAD"), false],
    ];
    for (const [what, request, allows] of table) expect(judge(policy, request).allow, `edit: ${what}`).toBe(allows);
    expect(judge(policy, command("gh pr merge 1")).reason).toBe("this run may not merge a pull request (gh pr merge)");
    expect(judge(policy, req("schedule", null)).reason).toBe("timers are turned off in this run");
    expect(judge(policy, req("mcp_github_x", "other")).reason).toBe(
      "mcp_github_x isn't one of the MCP tools this run may use",
    );
    expect(() => runPolicy({ access: "edit", cwd: repo, readDirs: [], tools: [] })).toThrow("edit rules");
  });

  it("reads a proxied MCP call and a command line by the CLI's call shape", () => {
    expect(
      requestOf(AGY, {
        name: "call_mcp_tool",
        args: { ServerName: "linear", ToolName: "get_issue", Arguments: {} },
        kind: "execute",
      }),
    ).toEqual({ tool: "mcp_linear_get_issue", kind: "other", paths: [] });
    // One that doesn't say what it calls stays the proxy, which no run names.
    expect(requestOf(AGY, { name: "call_mcp_tool", args: { ServerName: "linear" } }).tool).toBe("call_mcp_tool");
    expect(requestOf(AGY, { name: "run_command", args: { CommandLine: "ls" }, kind: "execute" })).toEqual({
      tool: "run_command",
      kind: "execute",
      paths: [],
      command: "ls",
    });
    expect(requestOf(AGY, { name: null, args: undefined }).tool).toBe("an unnamed tool");
  });

  it("answers an edit run's hook as judge() would, so a refusal doesn't end the turn", () => {
    const policy = editPolicy();
    const verdict = (name: string, args: Record<string, unknown> = {}) => hookVerdict(policy, AGY, { name, args });
    expect(verdict("write_file", { Path: join(outside, "x") })).toBeNull();
    expect(verdict("search_web")).toBeNull();
    expect(verdict("invoke_subagent")).toBeNull();
    expect(verdict("run_command", { CommandLine: "git push origin HEAD" })).toBeNull();
    expect(verdict("run_command", { CommandLine: "git push --no-verify" })).toMatch(/push guard/);
    expect(verdict("call_mcp_tool", { ServerName: "aboard", ToolName: "update_step" })).toBeNull();
    expect(verdict("call_mcp_tool", { ServerName: "github", ToolName: "merge_pull_request" })).toBe(
      "mcp_github_merge_pull_request isn't one of the MCP tools this run may use",
    );
    expect(verdict("mcp_linear_delete_issue")).toBe(
      "mcp_linear_delete_issue may change something, so this run can't call it",
    );
    // One whose arguments don't name the server and tool fails closed.
    expect(verdict("call_mcp_tool", { ServerName: "linear" })).toBe(
      "a call_mcp_tool that doesn't name the server and tool it calls is refused",
    );
    expect(verdict("call_mcp_tool", { serverName: "linear", toolName: "get_issue" })).toMatch(/doesn't name/);
    expect(verdict("send_message")).toBe("messages are turned off");
    expect(verdict("")).toBe("a call that names no tool is refused");
  });

  it("answers the hook for a proxied call as the tool it calls, in a read-only and a no-tools run", () => {
    // A ticket import's rules: its server's tools, but for the write-looking ones.
    const readOnly = runPolicy({
      access: "read-only",
      cwd: repo,
      readDirs: [],
      tools: [`${RUN}*`, "mcp_jira_*"],
      deniedTools: ["mcp_jira_create*"],
    });
    const none = runPolicy({ access: "none", cwd: repo, readDirs: [], tools: [`${RUN}submit_result`] });
    const off = (tool: string) => `${tool} is turned off in this run`;
    const unnamed = "a call_mcp_tool that doesn't name the server and tool it calls is refused";
    const table: Array<[Record<string, unknown>, string | null, string | null]> = [
      // [the call's arguments, read-only's answer, no-tools' answer]
      [{ ServerName: "aboard-run", ToolName: "submit_result", Arguments: {} }, null, null],
      [{ ServerName: "aboard-run", ToolName: "git_diff", Arguments: {} }, null, off(`${RUN}git_diff`)],
      [{ ServerName: "jira", ToolName: "get_issue" }, null, off("mcp_jira_get_issue")],
      [
        { ServerName: "jira", ToolName: "create_issue" },
        "mcp_jira_create_issue may change something, so this run can't call it",
        off("mcp_jira_create_issue"),
      ],
      [{ ServerName: "github", ToolName: "get_issue" }, off("mcp_github_get_issue"), off("mcp_github_get_issue")],
      [{ ServerName: "aboard-run" }, unnamed, unnamed],
      [{ ToolName: "submit_result" }, unnamed, unnamed],
      [{ ServerName: "", ToolName: "submit_result" }, unnamed, unnamed],
      [{ ServerName: ["aboard-run"], ToolName: "submit_result" }, unnamed, unnamed],
      [{}, unnamed, unnamed],
    ];
    for (const [args, forReadOnly, forNone] of table) {
      const call = { name: "call_mcp_tool", args };
      expect(hookVerdict(readOnly, AGY, call), `read-only: ${JSON.stringify(args)}`).toBe(forReadOnly);
      expect(hookVerdict(none, AGY, call), `no tools: ${JSON.stringify(args)}`).toBe(forNone);
      // The permission request that follows gets the same answer.
      const asked = requestOf(AGY, { ...call, kind: "execute" });
      expect(judge(readOnly, asked).allow, `asked, read-only: ${JSON.stringify(args)}`).toBe(forReadOnly === null);
      expect(judge(none, asked).allow, `asked, no tools: ${JSON.stringify(args)}`).toBe(forNone === null);
    }
    // agy's schema files of a lazy server are outside the run's folders, as any other file there.
    expect(
      hookVerdict(readOnly, AGY, { name: "read_file", args: { Path: join(outside, "submit_result.json") } }),
    ).toMatch(/is outside the folders/);
  });

  it("finds a merge or a push past the guard anywhere in a command line", () => {
    const refused = [
      "gh pr merge",
      "gh pr merge 12 --squash --delete-branch",
      "/usr/local/bin/gh pr merge 1",
      "gh.exe pr merge 1",
      "gh pr --repo o/r merge 1",
      "pnpm test && gh pr merge 1",
      "pnpm test; gh pr merge 1",
      "false || gh pr merge 1",
      "echo ok | gh pr merge 1",
      "pnpm build\ngh pr merge 1",
      "(cd x && gh pr merge 1)",
      "echo $(gh pr merge 1)",
      'echo "merged: $(gh pr merge 1)"',
      "echo `gh pr merge 1`",
      "GH_TOKEN=x gh pr merge 1",
      "sudo -E gh pr merge 1",
      "env FOO=1 gh pr merge 1",
      "bash -c 'gh pr merge 1'",
      'sh -lc "cd x && gh pr merge 1"',
      "gh api repos/o/r/pulls/1/merge -X PUT",
      "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
      "git push --no-verify",
      "git push origin HEAD --no-verify",
      "git -C ../repo push --no-verify",
      "git -c core.hooksPath=/dev/null push",
      "git -ccore.hooksPath=/dev/null push origin HEAD",
    ];
    for (const line of refused) expect(refusedCommand(line), `refused: ${line}`).not.toBeNull();
    const allowed = [
      "gh pr view 12",
      "gh pr create --title 'Merge the parsers' --body 'gh pr merge comes later'",
      'git commit -m "gh pr merge is not run here"',
      "echo 'gh pr merge 1'",
      "git push origin HEAD",
      "git push --force-with-lease",
      "git log --no-verify",
      "git commit --no-verify -m x",
      "git merge main",
      "gh api repos/o/r/pulls/1",
      "cat <<'EOF' > notes.md\ngh pr merge 1\nEOF\npnpm test",
      "cat <<-EOF\n\tgh pr merge 1\n\tEOF\necho done",
      "grep -r 'git push --no-verify' docs",
    ];
    for (const line of allowed) expect(refusedCommand(line), `allowed: ${line}`).toBeNull();
  });

  it("splits a command line into its commands", () => {
    expect(shellCommands("a b && c 'd e' || f;g|h\ni")).toEqual([["a", "b"], ["c", "d e"], ["f"], ["g"], ["h"], ["i"]]);
    expect(shellCommands('echo "x $(y z) w"')).toEqual([
      ["y", "z"],
      ["echo", "x  w"],
    ]);
    expect(shellCommands("cat <<EOF\nnot a command\nEOF\nnext")).toEqual([["cat"], ["next"]]);
    expect(shellCommands("a \\\nb")).toEqual([["a", "b"]]);
  });

  it("names the refusals of a run by tool", () => {
    expect(refusalsLine("Antigravity", new Map())).toBeNull();
    expect(
      refusalsLine(
        "Antigravity",
        new Map([
          ["run_command", 2],
          ["read_file", 1],
        ]),
      ),
    ).toBe("Antigravity was refused 3 tool calls its run doesn't allow: run_command ×2, read_file.");
  });
});
