import { BRAND } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { RUN_SERVER_NAME } from "../../mcp/runTokens.ts";
import { agentArgs, pushDenyRules } from "./headlessAgent.ts";
import { headlessArgs } from "./headlessReview.ts";

const SESSION = "11111111-2222-4333-8444-555555555555";
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("headless agent", () => {
  it("allows an edit agent the extra tools it is given, and still denies the pushes and merges", () => {
    const args = agentArgs({
      access: "edit",
      budgetUsd: 1,
      sessionId: SESSION,
      model: null,
      defaultBranch: "main",
      tools: ["mcp__issue-tracker", "mcp__issue-tracker__search_jira"],
    });
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
    expect(allowed).toEqual(
      expect.arrayContaining(["Bash", `mcp__${BRAND.id}`, "mcp__issue-tracker", "mcp__issue-tracker__search_jira"]),
    );
    const denied = args.slice(args.indexOf("--disallowedTools") + 1);
    expect(denied).toEqual(expect.arrayContaining(pushDenyRules("main")));
    expect(args).not.toContain("--strict-mcp-config");
  });

  it("gives an untrusted agent with run tools the run's server and nothing more", () => {
    const base = {
      access: "read-only",
      budgetUsd: 1,
      sessionId: SESSION,
      model: null,
      defaultBranch: null,
      runTools: { url: "http://127.0.0.1:1/mcp/run", configPath: "/tmp/run-mcp.json" },
    } as const;
    const locked = agentArgs({ ...base, untrusted: true });
    expect(locked).toContain("--strict-mcp-config");
    expect(after(locked, "--mcp-config")).toBe("/tmp/run-mcp.json");
    const allowed = locked.slice(locked.indexOf("--allowedTools") + 1, locked.indexOf("--disallowedTools"));
    expect(allowed).toContain(`mcp__${RUN_SERVER_NAME}`);
    // No gh, and not the board's own tools.
    expect(allowed.some((t) => t.includes("gh "))).toBe(false);
    expect(allowed).not.toContain(`mcp__${BRAND.id}`);
    // Its run tools are the only server it gets.
    expect(locked.slice(locked.indexOf("--mcp-config") + 1, locked.indexOf("--setting-sources"))).toEqual([
      "/tmp/run-mcp.json",
    ]);
    // Any other run keeps the user's servers and gets the run's on top.
    const open = agentArgs(base);
    expect(open).not.toContain("--strict-mcp-config");
    expect(after(open, "--mcp-config")).toBe("/tmp/run-mcp.json");
    // A no-tools run gets none.
    const none = agentArgs({ ...base, access: "none" });
    expect(none).not.toContain("--mcp-config");
    expect(none).not.toContain(`mcp__${RUN_SERVER_NAME}`);
  });

  it("denies the tools it is told to, after --disallowedTools and before the budget", () => {
    const merge = `mcp__${BRAND.id}__merge_task_pr`;
    const args = agentArgs({
      access: "read-only",
      budgetUsd: 1,
      sessionId: SESSION,
      model: null,
      defaultBranch: "main",
      deniedTools: [merge],
    });
    const denied = args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--max-budget-usd"));
    expect(denied).toContain(merge);
    expect(denied).toContain("Bash(gh pr merge*)");
    expect(args.indexOf(merge)).toBeGreaterThan(args.indexOf("--disallowedTools"));
  });

  it("keeps a read-only agent that reads untrusted text to its worktree, away from MCP servers", () => {
    const base = { access: "read-only", budgetUsd: 1, sessionId: SESSION, model: null, defaultBranch: null } as const;
    const open = agentArgs(base);
    expect(open).toContain(`mcp__${BRAND.id}`);
    expect(open).toContain("Read");
    expect(open).not.toContain("--strict-mcp-config");
    const closed = agentArgs({ ...base, untrusted: true });
    expect(closed).not.toContain(`mcp__${BRAND.id}`);
    expect(closed).toContain("--strict-mcp-config");
    // File tools only reach the working directory: a bare Read would reach any file the user can.
    expect(closed).toEqual(expect.arrayContaining(["Read(./**)", "Grep(./**)", "Glob(./**)"]));
    for (const bare of ["Read", "Grep", "Glob"]) expect(closed).not.toContain(bare);
    // The checkout's own settings (allow rules, hooks) must not apply.
    expect(closed.slice(closed.indexOf("--setting-sources"), closed.indexOf("--setting-sources") + 2)).toEqual([
      "--setting-sources",
      "user",
    ]);
    // And only the built-in tools it needs, whatever the user's own settings allow.
    expect(closed.slice(closed.indexOf("--tools"), closed.indexOf("--tools") + 2)).toEqual([
      "--tools",
      "Read,Grep,Glob",
    ]);
    expect(open).not.toContain("--tools");
    const allowed = closed.slice(closed.indexOf("--allowedTools") + 1, closed.indexOf("--disallowedTools"));
    expect(allowed).toEqual(["Read(./**)", "Grep(./**)", "Glob(./**)"]);
    // Its folder's git history comes from the board, and it is told which tool to call.
    expect(closed).not.toContain("--append-system-prompt");
    const served = agentArgs({
      ...base,
      untrusted: true,
      runTools: { url: "http://x", configPath: "/tmp/run.json", workspace: true },
    });
    expect(after(served, "--append-system-prompt")).toContain(`git diff: mcp__${BRAND.id}-run__git_diff`);
    // Untrusted only means something for a read-only agent.
    expect(agentArgs({ ...base, access: "edit", untrusted: true })).not.toContain("--strict-mcp-config");
    expect(open).not.toContain("--setting-sources");
  });

  it("holds an isolated read-only agent apart from the user's servers and the checkout's settings", () => {
    const base = { access: "read-only", budgetUsd: 1, sessionId: SESSION, model: null, defaultBranch: null } as const;
    const args = agentArgs({ ...base, isolated: true, ephemeral: true });
    expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--setting-sources", "user"]));
    expect(args).toContain("--no-session-persistence");
    expect(args).not.toContain(`mcp__${BRAND.id}`);
    // It reads any file and git's history, and has only the built-in tools it needs, whatever the user's settings allow.
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
    expect(allowed).toEqual(["Read", "Grep", "Glob"]);
    // Its run tools are the only server it gets, git's history among them.
    const runTools = { url: "http://x", configPath: "/tmp/run.json", workspace: true };
    const tools = agentArgs({ ...base, isolated: true, runTools });
    expect(after(tools, "--append-system-prompt")).toContain(`git diff: mcp__${BRAND.id}-run__git_diff`);
    expect(args).not.toContain("--append-system-prompt");
    expect(tools.slice(tools.indexOf("--strict-mcp-config"), tools.indexOf("--strict-mcp-config") + 3)).toEqual([
      "--strict-mcp-config",
      "--mcp-config",
      "/tmp/run.json",
    ]);
    // Without it, a read-only agent keeps the user's servers, the board's included.
    expect(agentArgs(base)).toContain(`mcp__${BRAND.id}`);
    expect(agentArgs(base)).not.toContain("--strict-mcp-config");
  });

  it("gives no reviewer or untrusted run a shell or an edit tool, so a broad Bash rule in the user's own settings allows nothing", () => {
    const runTools = { url: "http://x", configPath: "/tmp/run.json", workspace: true };
    const base = { access: "read-only", sessionId: SESSION, model: null, defaultBranch: null, runTools } as const;
    const isolated = agentArgs({ ...base, isolated: true });
    const files = ["Read", "Grep", "Glob"];
    // The user's settings are read (some carry the login) and allow rules add up, so what counts is which tools exist.
    for (const [args, allowed] of [
      [isolated, files],
      [headlessArgs(null, null, [], runTools), files],
      [agentArgs({ ...base, untrusted: true }), files.map((tool) => `${tool}(./**)`)],
      // Untrusted wins over isolated: its file tools stay in the folder.
      [agentArgs({ ...base, isolated: true, untrusted: true }), files.map((tool) => `${tool}(./**)`)],
    ] as const) {
      expect(after(args, "--tools")).toBe("Read,Grep,Glob");
      expect(after(args, "--setting-sources")).toBe("user");
      expect(args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"))).toEqual([
        ...allowed,
        `mcp__${BRAND.id}-run`,
      ]);
      expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "/tmp/run.json"]));
    }
  });

  it("denies git's --output, which writes a file, in every read-only run", () => {
    const base = { access: "read-only", sessionId: SESSION, model: null, defaultBranch: null } as const;
    for (const input of [base, { ...base, isolated: true }, { ...base, untrusted: true }]) {
      const args = agentArgs(input);
      expect(args.slice(args.indexOf("--disallowedTools") + 1)).toContain("Bash(git *--output*)");
    }
    expect(agentArgs({ ...base, access: "edit" })).not.toContain("Bash(git *--output*)");
  });

  it("can have no tools at all: none built in, no MCP servers, nothing allowed", () => {
    const args = agentArgs({
      access: "none",
      budgetUsd: 1,
      sessionId: SESSION,
      model: null,
      defaultBranch: null,
      tools: ["Bash(gh pr review *)"],
    });
    expect(after(args, "--tools")).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(after(args, "--permission-mode")).toBe("dontAsk");
    expect(args).not.toContain("--allowedTools");
    for (const tool of ["Read", "Bash(gh pr review *)", `mcp__${BRAND.id}`]) expect(args).not.toContain(tool);
  });

  it("denies force-pushes, pushes to the default branch and merging, in every written form", () => {
    const rules = pushDenyRules("main");
    for (const rule of [
      "Bash(git push --force*)",
      "Bash(git push * --force*)",
      "Bash(git push * -f)",
      "Bash(git push * +*)",
      "Bash(git -C * push * --force*)",
      "Bash(git push * main)",
      "Bash(git push * *:main)",
      "Bash(git push * *:refs/heads/main)",
      "Bash(git -C * push * main)",
      "Bash(gh pr merge*)",
    ]) {
      expect(rules).toContain(rule);
    }
    // A rule ending in ":*" is Claude Code's prefix syntax and would deny every push.
    expect(rules.filter((r) => r.endsWith(":*)"))).toEqual([]);
    expect(pushDenyRules(null).some((r) => r.includes("main"))).toBe(false);
    const args = agentArgs({ access: "edit", budgetUsd: 1, sessionId: SESSION, model: null, defaultBranch: "main" });
    expect(args.slice(args.indexOf("--disallowedTools") + 1)).toEqual(expect.arrayContaining(rules));
  });
});
