import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { BOARD_TOKEN_ENV } from "../../integrations/agents/headlessAgent.ts";
import {
  cantStart,
  cliStatuses,
  detachedSessionScript,
  findCommands,
  startDetached,
  type DetachedHost,
  type ProcessAnswer,
} from "./detachedSessions.ts";

const ok = (stdout = ""): ProcessAnswer => ({ code: 0, stdout, stderr: "" });
const failed = (stderr: string, code = 1): ProcessAnswer => ({ code, stdout: "", stderr });

/** A host whose programs answer from `answer`, recording each call and the script it was given while it existed. */
function hostWith(
  answer: (file: string, args: readonly string[]) => ProcessAnswer,
  platform: NodeJS.Platform = "linux",
) {
  const calls: { file: string; args: readonly string[] }[] = [];
  const scripts: string[] = [];
  const warnings: string[] = [];
  const host: DetachedHost = {
    platform,
    scriptsDir: join(mkdtempSync(join(tmpdir(), "detached-")), "scripts"),
    machine: () => "engine",
    log: { info: () => {}, warn: (m: string) => warnings.push(m), error: () => {} } as unknown as DetachedHost["log"],
    run: (file, args) => {
      calls.push({ file, args });
      const script = args.at(-1);
      if (args.includes("new-session") && script && existsSync(script)) scripts.push(readFileSync(script, "utf8"));
      return Promise.resolve(answer(file, args));
    },
  };
  return { host, calls, scripts, warnings };
}

const TMUX = `${BRAND.id}-0123456789ab`;

describe("findCommands and what a machine can start", () => {
  it("reads the paths a login shell finds, and says why a CLI can't start", async () => {
    const { host, calls } = hostWith(() => ok("tmux\t/usr/bin/tmux\nclaude\t/home/u/.local/bin/claude\nbogus\n"));
    const found = await findCommands(host);
    expect(calls[0]!.file).toBe("sh");
    expect(calls[0]!.args[0]).toBe("-lc");
    expect(found.get("tmux")).toBe("/usr/bin/tmux");
    expect(cantStart(host, found, "claude-code")).toBeNull();
    expect(cantStart(host, found, "codex")).toMatch(/Codex \(codex\) isn't installed on engine/);
    const statuses = cliStatuses(host, found);
    expect(statuses.find((s) => s.harness === "claude-code")).toMatchObject({ available: true });
    expect(statuses.find((s) => s.harness === "codex")).toMatchObject({ available: false });
  });

  it("refuses without tmux, and on Windows, pointing at a T3 Code thread", () => {
    const { host } = hostWith(() => ok());
    expect(cantStart(host, new Map([["claude", "/bin/claude"]]), "claude-code")).toMatch(/tmux isn't installed/);
    const windows = hostWith(() => ok(), "win32").host;
    expect(cantStart(windows, new Map([["tmux", "/x"]]), "claude-code")).toMatch(/Windows.*T3 Code thread/);
  });
});

describe("detachedSessionScript", () => {
  it("removes itself, runs the CLI with the runner's MCP in its folder, then marks the session ended", () => {
    const script = detachedSessionScript({
      cwd: "/work/a b",
      argv: ["claude", "--session-id", "x", "--", "it's the prompt"],
      mcpUrl: "http://127.0.0.1:4318/mcp",
    });
    const lines = script.split("\n");
    expect(lines[0]).toBe('rm -f -- "$0"');
    expect(script).toContain("cd '/work/a b' || exit 4");
    expect(script).toContain("claude --mcp-config");
    expect(script).toContain(`'it'\\''s the prompt'`);
    expect(script.indexOf("tmux set-option -q @ended 1")).toBeGreaterThan(script.indexOf("claude"));
  });

  it("gives the CLI the runner's token off its command line, when the runner's server has one", () => {
    const decoded = (script: string) =>
      [...script.matchAll(/printf %s (\S+) \| base64 -d/g)].map((m) => Buffer.from(m[1]!, "base64").toString());
    const cliLine = (script: string, cli: string) => script.split("\n").find((line) => line.startsWith(cli))!;
    const base = { cwd: "/work", argv: ["claude", "--", "go"], mcpUrl: "http://127.0.0.1:4318/mcp" };

    // Claude Code: a config file only this user can read, with the token as a header, removed when the CLI exits.
    const claude = detachedSessionScript({ ...base, mcpToken: "s3cret&x" });
    expect(cliLine(claude, "claude")).toContain('--mcp-config "$mcp_config"');
    expect(cliLine(claude, "claude")).not.toContain("printf");
    expect(claude).toContain("(umask 077; printf");
    expect(JSON.parse(decoded(claude)[0]!)).toEqual({
      mcpServers: {
        [BRAND.id]: { type: "http", url: base.mcpUrl, headers: { Authorization: "Bearer s3cret&x" } },
      },
    });
    expect(claude.indexOf('\nrm -f -- "$mcp_config"\n')).toBeGreaterThan(claude.indexOf("claude --mcp-config"));
    // Killing the tmux session while the CLI runs hangs up on the script, which removes the file then too.
    expect(claude.indexOf(`trap 'rm -f -- "$mcp_config"; exit 129' HUP TERM`)).toBeLessThan(
      claude.indexOf("umask 077"),
    );

    // Codex: the variable it is told to send as the bearer token.
    const codex = detachedSessionScript({ ...base, argv: ["codex", "go"], mcpToken: "t" });
    expect(cliLine(codex, "codex")).toContain(`bearer_token_env_var="${BOARD_TOKEN_ENV}"`);
    expect(decoded(cliLine(codex, "codex"))).toEqual([JSON.stringify(base.mcpUrl)]);
    expect(codex).toMatch(new RegExp(`^${BOARD_TOKEN_ENV}=.*; export ${BOARD_TOKEN_ENV}$`, "m"));
    expect(decoded(codex)).toContain("t");
    expect(codex).toContain(`unset ${BOARD_TOKEN_ENV}`);

    // No token, nothing of the kind.
    const plain = detachedSessionScript(base);
    expect(plain).not.toContain("mcp_config");
    expect(decoded(plain).join()).not.toContain("Authorization");
  });
});

describe.skipIf(process.platform === "win32")("the session script under sh", () => {
  /**
   * Runs the script for a fake CLI that waits until it gets a signal, in a process group of its own as tmux's pane
   * would, with a fake tmux and login shell that record their calls. `signal` goes to the whole group, as a Ctrl-C or
   * a killed tmux session does, once the CLI runs. (CI's Ubuntu runs it under dash, this computer's sh may be bash.)
   */
  async function runScript(signal: NodeJS.Signals, opts: { cli?: "claude" | "codex"; token?: string | null } = {}) {
    const { cli = "claude", token = "t" } = opts;
    const home = mkdtempSync(join(tmpdir(), "detached-sh-"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(home, "log");
    const fake = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    // Like Claude Code, it quits by itself on a Ctrl-C. It notes the token Codex would read, to see it was set.
    fake(
      cli,
      [
        `trap 'echo cli-quit >> ${log}; exit 0' INT`,
        `echo "cli-ran \${${BOARD_TOKEN_ENV}:-}" >> ${log}`,
        "while :; do sleep 0.05; done",
      ].join("\n"),
    );
    fake("tmux", `echo "tmux $*" >> ${log}`);
    fake("login-shell", `echo "shell-left \${${BOARD_TOKEN_ENV}:-}" >> ${log}`);
    const file = join(home, "session.sh");
    writeFileSync(
      file,
      detachedSessionScript({ cwd: home, argv: [join(bin, cli), "go"], mcpUrl: "http://x/mcp", mcpToken: token }),
    );
    const child = spawn("sh", [file], {
      detached: true,
      stdio: "ignore",
      env: { HOME: home, SHELL: join(bin, "login-shell"), PATH: "/usr/bin:/bin" },
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    const logged = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
    await vi.waitFor(() => expect(logged()).toContain("cli-ran"), { timeout: 5000 });
    const configWhileRunning = existsSync(`${file}.mcp.json`);
    process.kill(-child.pid!, signal);
    return { code: await exited, log: logged(), configWhileRunning, configAfter: existsSync(`${file}.mcp.json`) };
  }

  it("goes on to mark the session ended and leave a shell after a Ctrl-C, with Claude Code's token file gone", async () => {
    const run = await runScript("SIGINT");
    expect(run.configWhileRunning).toBe(true);
    expect(run.log).toContain("cli-quit");
    expect(run.log).toContain("tmux set-option -q @ended 1");
    expect(run.log).toContain("shell-left");
    expect(run.configAfter).toBe(false);
  });

  it("does the same for Codex, with its token in the CLI's environment and not the shell left after it", async () => {
    const run = await runScript("SIGINT", { cli: "codex", token: "s3cret" });
    expect(run.log).toContain("cli-ran s3cret");
    expect(run.log).toContain("cli-quit");
    expect(run.log).toContain("tmux set-option -q @ended 1");
    expect(run.log).toMatch(/^shell-left $/m);
  });

  it("does the same for a CLI on a runner with no token", async () => {
    const run = await runScript("SIGINT", { token: null });
    expect(run.configWhileRunning).toBe(false);
    expect(run.log).toContain("cli-quit");
    expect(run.log).toContain("tmux set-option -q @ended 1");
    expect(run.log).toContain("shell-left");
  });

  it("removes the token file when its tmux session is killed", async () => {
    const run = await runScript("SIGHUP");
    expect(run.configWhileRunning).toBe(true);
    expect(run.code).toBe(129);
    expect(run.log).not.toContain("tmux set-option");
    expect(run.configAfter).toBe(false);
  });
});

describe("startDetached", () => {
  const input = () => ({ tmux: TMUX, cwd: "/work", script: "echo hi\n", tmuxPath: "/usr/bin/tmux" });

  it("starts tmux in a systemd scope of its own on Linux", async () => {
    const { host, calls, scripts } = hostWith((file, args) =>
      args[0] === "has-session" ? failed("no session") : ok(),
    );
    await startDetached(host, input());
    const scoped = calls.find((c) => c.file === "systemd-run")!;
    expect(scoped.args.slice(0, 4)).toEqual(["--user", "--scope", "--quiet", "--collect"]);
    expect(scoped.args).toContain("/usr/bin/tmux");
    expect(scoped.args).toEqual(expect.arrayContaining(["new-session", "-d", "-s", TMUX, "-c", "/work"]));
    expect(scripts).toEqual(["echo hi\n"]);
    expect(calls.some((c) => c.file === "/usr/bin/tmux" && c.args[0] === "new-session")).toBe(false);
  });

  it("starts it plainly when there is no user systemd, and says it won't outlive the runner", async () => {
    const { host, calls, warnings } = hostWith((file, args) =>
      args[0] === "has-session" ? failed("") : file === "systemd-run" ? failed("Failed to connect to bus") : ok(),
    );
    await startDetached(host, input());
    expect(calls.some((c) => c.file === "/usr/bin/tmux" && c.args[0] === "new-session")).toBe(true);
    expect(warnings[0]).toMatch(/stops when the runner does/);
  });

  it("closes an ended session of that name first, and refuses one still running", async () => {
    const ended = hostWith((_, args) => (args[0] === "show-options" ? ok("1\n") : ok()));
    await startDetached(ended.host, input());
    expect(ended.calls.some((c) => c.args[0] === "kill-session")).toBe(true);

    const running = hostWith((_, args) => (args[0] === "show-options" ? ok("") : ok()));
    await expect(startDetached(running.host, input())).rejects.toThrow(/already running on engine/);
    expect(running.calls.some((c) => c.args.includes("new-session"))).toBe(false);
  });

  it("says what tmux said when it can't start, and leaves no script behind", async () => {
    const { host } = hostWith((file, args) =>
      args[0] === "has-session" ? failed("") : args.includes("new-session") ? failed("bad cwd") : ok(),
    );
    await expect(startDetached(host, input())).rejects.toThrow(/tmux couldn't start the session on engine: bad cwd/);
    expect(readdirSync(host.scriptsDir)).toEqual([]);
  });

  it("asks its start lease again before tmux is started plainly, after systemd took its time and failed", async () => {
    const { host, calls } = hostWith((file, args) =>
      args[0] === "has-session" ? failed("") : file === "systemd-run" ? failed("Failed to connect to bus") : ok(),
    );
    let asked = 0;
    const refused = startDetached(host, {
      ...input(),
      beforeStart: async () => {
        asked += 1;
        if (asked > 1) throw new Error("its task was taken from engine");
      },
    });
    await expect(refused).rejects.toThrow("its task was taken from engine");
    expect(asked).toBe(2);
    expect(calls.some((c) => c.file === "/usr/bin/tmux" && c.args[0] === "new-session")).toBe(false);
    expect(readdirSync(host.scriptsDir)).toEqual([]);
  });

  it("asks its start lease last, after an ended session is closed, and starts nothing when it is refused", async () => {
    const { host, calls } = hostWith((_, args) => (args[0] === "show-options" ? ok("1\n") : ok()));
    const asked: string[] = [];
    const refused = startDetached(host, {
      ...input(),
      beforeStart: async () => {
        asked.push(calls.map((c) => c.args[0]).join(","));
        throw new Error("its task was taken from engine");
      },
    });
    await expect(refused).rejects.toThrow("its task was taken from engine");
    expect(asked[0]).toContain("kill-session");
    expect(calls.some((c) => c.args.includes("new-session"))).toBe(false);
    expect(readdirSync(host.scriptsDir)).toEqual([]);
  });
});
