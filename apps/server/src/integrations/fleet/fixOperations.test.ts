import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineLogin, MachineSudo } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  fixAgentArgs,
  fixAgentPrompt,
  fixCommandOperation,
  fixWithAgentOperation,
  privilegeDenyRules,
  t3LinksRepairOperation,
  type FixDeps,
} from "./fixOperations.ts";
import { operationExec } from "./operations.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "fix-ops-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const script = (dir: string, name: string, lines: string[]) => {
  const path = join(dir, name);
  writeFileSync(path, ["#!/bin/sh", ...lines].join("\n"));
  chmodSync(path, 0o755);
  return path;
};

function deps(
  dir: string,
  over: {
    sudo?: MachineSudo | null;
    claude?: MachineLogin["state"];
    pm?: "apt" | "brew";
    setpriv?: boolean;
  } = {},
): FixDeps & { forgotten: string[] } {
  const forgotten: string[] = [];
  // The login shell: each line it is asked to run goes to a log; the fix's check passes.
  const shell = script(dir, "shell.sh", [`printf '%s\\n' "$2" >> '${join(dir, "shell.log")}'`, "exit 0"]);
  return {
    forgotten,
    platform: "linux",
    t3Home: join(dir, "t3"),
    userHome: join(dir, "home"),
    readiness: {
      shell,
      within: () =>
        Promise.resolve({
          os: { id: "ubuntu", name: "Ubuntu", packageManager: over.pm ?? "apt" },
          items: [],
          sudo: "asks",
        }),
      forget: () => void forgotten.push("readiness"),
      sudoNow: () => Promise.resolve(over.sudo === undefined ? "asks" : over.sudo),
    },
    logins: {
      loginsWithin: () => Promise.resolve([{ name: "claude", state: over.claude ?? "ok", detail: null }]),
      forget: () => void forgotten.push("logins"),
    },
    // Claude Code: records its arguments and prompt, and answers as `claude -p --output-format json` does.
    claude: () =>
      script(dir, "claude", [
        `printf '%s\\n' "$@" > '${join(dir, "claude.args")}'`,
        `cat > '${join(dir, "claude.prompt")}'`,
        `echo '{"type":"result","subtype":"success","is_error":false,"result":"Built tmux into ~/.local/bin.","session_id":"s1"}'`,
      ]),
    // setpriv: records what it was asked to set, then runs the program after `--`, as the real one does.
    setpriv: () =>
      over.setpriv === false
        ? null
        : script(dir, "setpriv", [
            `printf '%s\n' "$@" > '${join(dir, "setpriv.args")}'`,
            'while [ "$1" != "--" ]; do shift; done; shift',
            'exec "$@"',
          ]),
  };
}

const ctx = <Args>(args: Args, cwd: string) => {
  const signal = new AbortController().signal;
  return { args, cwd, signal, update: () => {}, exec: operationExec(cwd, signal, Date.now() + 30_000) };
};

describe.skipIf(process.platform === "win32")("the runner's fix operations", () => {
  it("refuses a fix whose command needs sudo on this machine, running nothing", async () => {
    const dir = tempDir();
    const op = fixCommandOperation(deps(dir, { pm: "apt" }));
    await expect(op.run(ctx({ fix: "install-tmux" as const }, dir))).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("it needs sudo. Run `sudo apt install tmux` yourself."),
    });
    expect(existsSync(join(dir, "shell.log"))).toBe(false);
  });

  it("runs a fix's own command in the login shell, forgets its checks and checks again", async () => {
    const dir = tempDir();
    const d = deps(dir, { pm: "brew" });
    const result = await fixCommandOperation(d).run(ctx({ fix: "install-tmux" as const }, dir));
    expect(result).toMatchObject({ ok: true, exitCode: 0, verified: true });
    const ran = readFileSync(join(dir, "shell.log"), "utf8").trim().split("\n");
    expect(ran[0]).toMatch(/^sh -lc .*brew.*install.*tmux/);
    expect(ran[1]).toContain("command -v tmux");
    expect(d.forgotten).toEqual(["readiness", "logins"]);
  });

  it("runs a fix and its check with what an ssh session gets, not the runner service's PATH", async () => {
    const dir = tempDir();
    // The shell records the PATH and a service-only variable it was started with.
    const shell = script(dir, "env-shell.sh", [
      `printf '%s|%s\\n' "$PATH" "$RUNNER_ONLY" >> '${join(dir, "env.log")}'`,
    ]);
    const d = deps(dir, { pm: "brew" });
    const op = fixCommandOperation({
      ...d,
      readiness: { ...d.readiness, shell },
      env: { HOME: dir, USER: "riv", PATH: "/opt/nvm/bin:/usr/bin:/bin", RUNNER_ONLY: "1" },
    });
    await op.run(ctx({ fix: "install-tmux" as const }, dir));
    const seen = readFileSync(join(dir, "env.log"), "utf8").trim().split("\n");
    // The fix's command, then its check: both see sshd's PATH and nothing of the service's.
    expect(seen).toHaveLength(2);
    for (const line of seen) expect(line).toBe("/usr/local/bin:/usr/bin:/bin|");
  });

  it("won't start the agent where sudo works without a password, or nobody can tell", async () => {
    const dir = tempDir();
    for (const sudo of ["passwordless", null] as const) {
      await expect(
        fixWithAgentOperation(deps(dir, { sudo })).run(
          ctx({ fix: "install-tmux" as const, machineName: "engine" }, dir),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }
    expect(existsSync(join(dir, "claude.args"))).toBe(false);
  });

  it("won't start the agent without Claude Code logged in", async () => {
    const dir = tempDir();
    await expect(
      fixWithAgentOperation(deps(dir, { claude: "logged-out" })).run(
        ctx({ fix: "install-tmux" as const, machineName: "engine" }, dir),
      ),
    ).rejects.toThrow("Claude Code isn't logged in on engine");
  });

  it("runs Claude Code with the deny rules, no MCP servers, a budget, and the item and its check in the prompt", async () => {
    const dir = tempDir();
    const d = deps(dir);
    const result = await fixWithAgentOperation(d).run(
      ctx({ fix: "install-tmux" as const, machineName: "engine", failedOutput: "E: permission denied" }, dir),
    );
    expect(result).toMatchObject({ ok: true, verified: true, output: "Built tmux into ~/.local/bin." });
    const args = readFileSync(join(dir, "claude.args"), "utf8").trim().split("\n");
    for (const rule of ["Bash(sudo *)", "Bash(* sudo *)", "Bash(su *)", "Bash(doas *)", "Bash(pkexec *)"]) {
      expect(args).toContain(rule);
    }
    expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--max-turns", "--max-budget-usd"]));
    expect(args.indexOf("--disallowedTools")).toBeGreaterThan(-1);
    const prompt = readFileSync(join(dir, "claude.prompt"), "utf8");
    expect(prompt).toContain("Install tmux");
    expect(prompt).toContain("`sudo apt install tmux`, which needs sudo");
    expect(prompt).toContain("sh -lc 'command -v tmux'");
    expect(prompt).toContain("E: permission denied");
    expect(d.forgotten).toEqual(["readiness", "logins"]);
    // Started with no_new_privs, so no setuid helper can make it root whatever sudoers says.
    expect(readFileSync(join(dir, "setpriv.args"), "utf8").split("\n").slice(0, 2)).toEqual(["--no-new-privs", "--"]);
  });

  it("won't start the agent on Linux without setpriv to start it with no_new_privs", async () => {
    const dir = tempDir();
    await expect(
      fixWithAgentOperation(deps(dir, { setpriv: false })).run(
        ctx({ fix: "install-tmux" as const, machineName: "engine" }, dir),
      ),
    ).rejects.toThrow("Fix with agent needs setpriv (util-linux) on engine");
    expect(existsSync(join(dir, "claude.args"))).toBe(false);
  });
});

describe("what the agent of a fix is given", () => {
  it("denies each command that becomes root however it is written", () => {
    const rules = privilegeDenyRules();
    for (const cmd of ["sudo", "su", "doas", "pkexec", "run0"]) {
      expect(rules).toEqual(
        expect.arrayContaining([
          `Bash(${cmd})`,
          `Bash(${cmd} *)`,
          `Bash(* ${cmd})`,
          `Bash(* ${cmd} *)`,
          // By path (/usr/bin/sudo …) and quoted for a shell (bash -c "sudo …").
          `Bash(*/${cmd} *)`,
          `Bash(*"${cmd} *)`,
          `Bash(*'${cmd} *)`,
        ]),
      );
    }
    const args = fixAgentArgs();
    // Deny rules come after the allowed tools, none of the board's own MCP tools are allowed.
    expect(args.slice(args.indexOf("--disallowedTools") + 1)).toEqual(expect.arrayContaining(rules));
    expect(args.some((a) => a.startsWith("mcp__"))).toBe(false);
  });

  it("is told the usual fix isn't an option only when it needs sudo", () => {
    const prompt = fixAgentPrompt({
      fix: "install-codex",
      machineName: "engine",
      command: "npm install -g @openai/codex",
      needsSudo: false,
    });
    expect(prompt).toContain("The usual fix is `npm install -g @openai/codex`.");
    expect(prompt).toContain("sh -lc 'command -v codex'");
  });
});

describe("the T3 link repair", () => {
  const PROFILE = "abcdef0123456789";
  /** What Cygwin writes in place of a link: the magic, then the target in UTF-16. */
  const PLACEHOLDER = Buffer.concat([Buffer.from("IntxLNK\x01", "latin1"), Buffer.from("/home/u/.gemini", "utf16le")]);

  /** A T3 home with one Antigravity profile whose config/skills link is a placeholder, its target there. */
  const t3HomeWithPlaceholder = () => {
    const dir = tempDir();
    const t3Home = join(dir, "t3");
    const userHome = join(dir, "home");
    mkdirSync(join(userHome, ".gemini", "config", "skills"), { recursive: true });
    const profile = join(t3Home, "userdata", "providers", "antigravity", PROFILE);
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "skills"), PLACEHOLDER);
    writeFileSync(join(profile, "config", "config.json"), "{}");
    return { dir, t3Home, userHome, profile };
  };

  it("deletes the placeholder and nothing else, then finds nothing left", async () => {
    const { dir, t3Home, userHome, profile } = t3HomeWithPlaceholder();
    const result = await t3LinksRepairOperation({ t3Home, userHome }).run(ctx({}, dir));
    expect(result).toEqual({
      ok: true,
      exitCode: null,
      output: expect.stringContaining("Deleted the stray file at 1 link"),
      verified: true,
    });
    expect(existsSync(join(profile, "config", "skills"))).toBe(false);
    expect(existsSync(join(profile, "config", "config.json"))).toBe(true);
    // Again: nothing to do, and still fine.
    expect(await t3LinksRepairOperation({ t3Home, userHome }).run(ctx({}, dir))).toMatchObject({
      ok: true,
      output: expect.stringContaining("No stray file"),
    });
  });

  it("isn't a command: Fix and Fix with agent refuse it", async () => {
    const dir = tempDir();
    const d = deps(dir);
    for (const op of [fixCommandOperation(d), fixWithAgentOperation(d)]) {
      await expect(
        op.run(ctx({ fix: "repair-t3-antigravity-links" as const, machineName: "engine" }, dir)),
      ).rejects.toMatchObject({ code: "VALIDATION" });
    }
    expect(existsSync(join(dir, "shell.log"))).toBe(false);
  });
});
