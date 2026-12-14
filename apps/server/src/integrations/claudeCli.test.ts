import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  claudeFailure,
  claudeOutput,
  cmdShimArgs,
  parseClaudeOutput,
  readClaudeResult,
  resolveExecutable,
  runClaude,
  runCli,
} from "./claudeCli.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("claude CLI", () => {
  it("resolves commands on PATH with Windows extensions", () => {
    const dir = mkdtempSync(join(tmpdir(), "headless-"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "claude.EXE"), "");
    const env = { PATH: join(dir, "bin"), PATHEXT: ".COM;.EXE" };
    expect(resolveExecutable("claude", env, "win32")?.toLowerCase()).toBe(join(dir, "bin", "claude.exe").toLowerCase());
    expect(resolveExecutable("missing", env, "win32")).toBeNull();
    expect(resolveExecutable(join(dir, "bin", "claude"), env, "win32")).not.toBeNull();
  });
  it("prefers a Windows shim over the extensionless script beside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "headless-"));
    writeFileSync(join(dir, "copilot"), "");
    writeFileSync(join(dir, "copilot.cmd"), "");
    const env = { PATH: dir, PATHEXT: ".EXE;.cmd" };
    expect(resolveExecutable("copilot", env, "win32")?.toLowerCase()).toBe(join(dir, "copilot.cmd").toLowerCase());
    expect(resolveExecutable("copilot", env, "linux")).toBe(join(dir, "copilot"));
  });
  // Only meaningful on Windows, where cmd.exe parses the line; the escaping is what makes it round-trip.
  it.runIf(process.platform === "win32")("runs a .cmd shim in a folder with spaces, arguments intact", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "headless-")), "Program Files", "claude cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "echo.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
    writeFileSync(join(dir, "claude.cmd"), '@node "%~dp0echo.mjs" %*\r\n');
    const args = [
      "--json-schema",
      JSON.stringify({ a: 'b "c"', d: ["x y", "&|<>^%!"] }),
      "Bash(git diff *)",
      "trailing\\",
    ];
    const child = spawnSync(process.env.ComSpec ?? "cmd.exe", cmdShimArgs(join(dir, "claude.cmd"), args), {
      windowsVerbatimArguments: true,
      encoding: "utf8",
    });
    expect(JSON.parse(child.stdout)).toEqual(args);
  });

  it("checks the structured output against the schema", () => {
    const schema = z.object({ title: z.string() });
    const ok = JSON.stringify({ is_error: false, total_cost_usd: 0.01, structured_output: { title: "x" } });
    expect(parseClaudeOutput(ok, schema, "import")).toEqual({ output: { title: "x" }, costUsd: 0.01, usage: [] });
    const wrong = JSON.stringify({ is_error: false, structured_output: { title: 3 } });
    expect(() => parseClaudeOutput(wrong, schema, "import")).toThrow("expected shape");
    const failed = JSON.stringify({ is_error: true, subtype: "error_max_turns" });
    expect(() => parseClaudeOutput(failed, schema, "import")).toThrow("Claude Code's import failed: error max turns");
  });

  it("says an API error's own text, not just its subtype", () => {
    const apiError = "API Error: 403 Forbidden: the request was refused";
    const refused = JSON.stringify({ is_error: true, subtype: "error_during_execution", result: apiError });
    expect(() => parseClaudeOutput(refused, z.unknown(), "review")).toThrow(
      `Claude Code's review failed: ${apiError} (error during execution)`,
    );
    const bare = JSON.stringify({ is_error: true, subtype: "success", result: apiError });
    expect(claudeFailure(readClaudeResult(bare), "agent")).toBe(apiError);
    // A limit keeps its name: the result is only what the agent last said.
    const budget = JSON.stringify({ is_error: true, subtype: "error_max_budget_usd", result: "Almost done" });
    expect(claudeFailure(readClaudeResult(budget), "agent")).toBe("error max budget usd");
    const long = JSON.stringify({ is_error: true, result: "x".repeat(900) });
    expect(claudeFailure(readClaudeResult(long), "agent")).toHaveLength(501);
    // Without an error flag the result is no failure text.
    expect(claudeFailure(readClaudeResult(JSON.stringify({ result: "fine" })), "agent")).toBe("fine");
  });

  // Windows ends the tree with taskkill /T; elsewhere the run is its own process group.
  it.skipIf(process.platform === "win32")("ends everything a timed-out run started", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-cli-kill-"));
    try {
      const pidFile = join(dir, "child.pid");
      const cli = join(dir, "claude");
      // Starts a child of its own, the way claude starts shells, and waits on it past the timeout.
      writeFileSync(cli, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\nwait\n`);
      chmodSync(cli, 0o755);
      await expect(runClaude({ cli, cwd: dir, prompt: "", args: [], timeoutMs: 500 })).rejects.toThrow(
        "didn't finish within",
      );
      const child = Number(readFileSync(pidFile, "utf8"));
      await expect.poll(() => alive(child), { timeout: 5_000 }).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("ends everything a run started when its signal aborts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-cli-abort-"));
    try {
      const pidFile = join(dir, "child.pid");
      const cli = join(dir, "claude");
      writeFileSync(cli, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\nwait\n`);
      chmodSync(cli, 0o755);
      const stop = new AbortController();
      const running = runClaude({ cli, cwd: dir, prompt: "", args: [], timeoutMs: 30_000, signal: stop.signal });
      await expect.poll(() => readFileSync(pidFile, { encoding: "utf8", flag: "a+" }).trim() !== "").toBe(true);
      stop.abort(new Error("The board is back"));
      await expect(running).rejects.toThrow("The board is back");
      const child = Number(readFileSync(pidFile, "utf8"));
      await expect.poll(() => alive(child), { timeout: 5_000 }).toBe(false);
      // One already aborted starts nothing.
      await expect(
        runClaude({ cli, cwd: dir, prompt: "", args: [], timeoutMs: 30_000, signal: stop.signal }),
      ).rejects.toThrow("The board is back");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("goes by the exit code of a CLI that ends without reading its prompt", async () => {
    // More than a pipe holds, so the write is still waiting when the CLI ends.
    const input = "x".repeat(4 * 1024 * 1024);
    const result = await runCli(process.execPath, ["-e", "process.exit(3)"], { input, timeoutMs: 30_000 });
    expect(result.code).toBe(3);
  });
  it("names the CLI it ran in a timeout or failure, Claude Code unless told otherwise", async () => {
    const hang = ["-e", "setTimeout(() => {}, 20000)"];
    await expect(claudeOutput(process.execPath, hang, { timeoutMs: 200, label: "Copilot CLI" })).rejects.toThrow(
      /^Copilot CLI didn't finish/,
    );
    await expect(claudeOutput(process.execPath, hang, { timeoutMs: 200 })).rejects.toThrow(
      /^Claude Code didn't finish/,
    );
    await expect(
      claudeOutput(process.execPath, ["-e", "process.exit(3)"], { timeoutMs: 5000, label: "Copilot CLI" }),
    ).rejects.toThrow(/^Copilot CLI -e exited with code 3/);
  });
});
