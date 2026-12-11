import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineRoute, ProviderId } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { checkSsh } from "./index.ts";
import { createReadinessDetector, loginShellEnvironment, parseSudoCheck, SUDO_CHECK_SCRIPT } from "./readiness.ts";
import type { SpawnSsh } from "./ssh.ts";

// What a machine is ready for (docs/features/remote-machines.md#ready-for): the board's ssh check, and the runner's own
// check of tmux and the CLIs in use.

/** An ssh that prints `out` and `err` and exits with `code`, or can't start (`error`); the calls it was given. */
function fakeSsh(result: { out?: string; err?: string; code?: number | null; error?: string }) {
  const calls: string[][] = [];
  const spawn: SpawnSsh = (args) => {
    calls.push(args);
    return {
      onStdout: (listener) => queueMicrotask(() => result.out && listener(result.out)),
      onStderr: (listener) => queueMicrotask(() => result.err && listener(result.err)),
      exit: new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              code: result.code === undefined ? 0 : result.code,
              ...(result.error ? { error: result.error } : {}),
            }),
          0,
        ),
      ),
      kill: () => {},
    };
  };
  return { spawn, calls };
}

const NOW = Date.parse("2026-11-29T10:00:00Z");
const ssh = (target = "riv@engine", port: number | null = null): MachineRoute => ({
  kind: "ssh",
  target,
  port,
  remotePort: 4318,
});
const machineWith = (routes: MachineRoute[]) => ({ id: "m1", name: "engine", routes });

describe("the board's ssh check of a machine", () => {
  it("passes when a BatchMode login runs the command there", async () => {
    const { spawn, calls } = fakeSsh({ out: "checked\n" });
    await expect(checkSsh(spawn, machineWith([ssh()]), () => NOW)).resolves.toEqual({
      target: "riv@engine",
      state: "ok",
      detail: null,
      fix: null,
      checkedAt: "2026-11-29T10:00:00.000Z",
    });
    expect(calls[0]).toContain("BatchMode=yes");
    expect(calls[0]!.at(-1)).toBe("sh -lc 'echo checked'");
  });

  it("offers ssh-copy-id, run on this machine, for a login that asks for a password", async () => {
    const { spawn } = fakeSsh({ err: "riv@engine: Permission denied (publickey,password).", code: 255 });
    const found = await checkSsh(spawn, machineWith([ssh("riv@engine", 2222)]), () => NOW);
    expect(found).toMatchObject({
      target: "riv@engine:2222",
      state: "failing",
      fix: { command: "ssh-copy-id -p 2222 riv@engine", where: "here" },
    });
    expect(found.detail).toContain("without asking for a password");
  });

  it("says why for a machine it can't reach, with nothing to copy", async () => {
    const { spawn } = fakeSsh({ err: "ssh: connect to host engine port 22: Connection timed out", code: 255 });
    await expect(checkSsh(spawn, machineWith([ssh()]), () => NOW)).resolves.toMatchObject({
      state: "failing",
      detail: "ssh riv@engine: connect to host engine port 22: Connection timed out",
      fix: null,
    });
  });

  it("asks to accept a host key it has never seen", async () => {
    const { spawn } = fakeSsh({ err: "Host key verification failed.", code: 255 });
    await expect(checkSsh(spawn, machineWith([ssh()]), () => NOW)).resolves.toMatchObject({
      state: "failing",
      fix: { command: "ssh riv@engine", where: "here" },
    });
  });

  it("can't tell when ssh won't start here, and has no route to try on a machine without one", async () => {
    const { spawn } = fakeSsh({ code: null, error: "spawn ssh ENOENT" });
    await expect(checkSsh(spawn, machineWith([ssh()]), () => NOW)).resolves.toMatchObject({ state: "unknown" });
    const direct = fakeSsh({ out: "checked\n" });
    await expect(
      checkSsh(direct.spawn, machineWith([{ kind: "direct", url: "https://engine.example.com" }]), () => NOW),
    ).resolves.toMatchObject({ target: null, state: "none" });
    expect(direct.calls).toHaveLength(0);
  });
});

describe("the runner's check of what a CLI session there would find", () => {
  function detector(out: string, opts: { enabled?: ProviderId[]; platform?: NodeJS.Platform } = {}) {
    const scripts: string[] = [];
    const found = createReadinessDetector(
      { enabledProviders: () => opts.enabled ?? ["claude-code", "codex", "copilot-cli", "t3-code"] },
      {
        platform: opts.platform ?? "linux",
        run: (script) => {
          scripts.push(script);
          return Promise.resolve({ code: 0, stdout: out, stderr: "" });
        },
      },
    );
    return { found, scripts };
  }

  it("gives the OS's own install command for tmux, and npm's for a CLI", async () => {
    const { found } = detector("tmux=no\ncli.claude-code=yes\ncli.codex=no\nos.id=arch\npm=pacman\nchecked\n", {
      enabled: ["claude-code", "codex"],
    });
    const ready = await found.within(1_000);
    expect(ready?.os).toEqual({ id: "arch", name: null, packageManager: "pacman" });
    expect(ready?.items).toEqual([
      expect.objectContaining({
        id: "tmux",
        state: "missing",
        fix: { command: "sudo pacman -S tmux", where: "machine" },
      }),
      expect.objectContaining({ id: "cli:claude-code", state: "ok", fix: null }),
      expect.objectContaining({
        id: "cli:codex",
        state: "missing",
        fix: { command: "npm install -g @openai/codex", where: "machine" },
      }),
    ]);
  });

  it("looks for Antigravity's agy and gives Google's installer when it's missing", async () => {
    const { found, scripts } = detector("tmux=yes\ncli.antigravity=no\nos.id=ubuntu\npm=apt\nchecked\n", {
      enabled: ["antigravity"],
    });
    const ready = await found.within(1_000);
    expect(scripts[0]).toContain("agy");
    expect(ready?.items).toEqual([
      expect.objectContaining({ id: "tmux", state: "ok" }),
      expect.objectContaining({
        id: "cli:antigravity",
        state: "missing",
        fix: { command: "curl -fsSL https://antigravity.google/cli/install.sh | bash", where: "machine" },
      }),
    ]);
  });

  it("looks only for the CLIs the board says are in use, and every one added without that", async () => {
    const { found, scripts } = detector("tmux=yes\nchecked\n");
    await found.within(1_000);
    expect(scripts[0]).toContain("cli.copilot-cli");
    found.setConfiguredProviders(["codex", "t3-code"]);
    const ready = await found.within(1_000);
    expect(scripts[1]).not.toContain("cli.claude-code");
    expect(ready?.items.map((i) => i.id)).toEqual(["tmux", "cli:codex"]);
  });

  it("can't tell when the login shell's check didn't finish", async () => {
    const { found } = detector("tmux=yes\n", { enabled: ["claude-code"] });
    expect((await found.within(1_000))?.items).toEqual([
      expect.objectContaining({ id: "tmux", state: "unknown" }),
      expect.objectContaining({ id: "cli:claude-code", state: "unknown" }),
    ]);
  });

  it("says CLI sessions don't open on Windows, without running anything", async () => {
    const { found, scripts } = detector("", { platform: "win32", enabled: ["claude-code"] });
    const ready = await found.within(1_000);
    expect(scripts).toHaveLength(0);
    expect(ready?.items[0]).toMatchObject({ id: "tmux", state: "missing", fix: null });
  });

  it("starts the login shell with what sshd gives a session, not the service's PATH", () => {
    expect(
      loginShellEnvironment({ HOME: "/home/riv", USER: "riv", PATH: "/opt/service/bin", SECRET_TOKEN: "x" }),
    ).toMatchObject({ HOME: "/home/riv", USER: "riv", PATH: "/usr/local/bin:/usr/bin:/bin" });
    expect(loginShellEnvironment({ SECRET_TOKEN: "x" })).not.toHaveProperty("SECRET_TOKEN");
  });
});

const shellPath = (shell: string): string | null => {
  try {
    return execFileSync("sh", ["-c", `command -v ${shell}`], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
};

describe.runIf(process.platform !== "win32")("the runner's check, through the user's own shell", () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A home whose shell startup file puts a folder holding `codex` and `tmux` on PATH, as fnm or volta setups do. */
  function home(file: string, line: (dir: string) => string) {
    const dir = mkdtempSync(join(tmpdir(), "readiness-home-"));
    homes.push(dir);
    const tools = join(dir, "tools");
    mkdirSync(tools);
    for (const tool of ["codex", "tmux"]) writeFileSync(join(tools, tool), "#!/bin/sh\n", { mode: 0o755 });
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), `${line(tools)}\n`);
    return dir;
  }

  // sh is everywhere; fish and zsh where they are installed (CI's runners have neither).
  const cases = [
    { shell: "sh", file: ".profile", line: (d: string) => `PATH=${d}:$PATH; export PATH` },
    { shell: "fish", file: ".config/fish/config.fish", line: (d: string) => `set -gx PATH ${d} $PATH` },
    { shell: "zsh", file: ".zshenv", line: (d: string) => `export PATH=${d}:$PATH` },
  ].flatMap((c) => {
    const path = shellPath(c.shell);
    return path ? [{ ...c, path }] : [];
  });

  it.each(cases)("finds a CLI on the PATH $file sets", async ({ path, file, line }) => {
    const dir = home(file, line);
    const found = createReadinessDetector(
      { enabledProviders: () => ["codex"] },
      { platform: "linux", shell: path, env: { HOME: dir, USER: "riv", PATH: "/usr/bin:/bin" } },
    );
    const ready = await found.within(15_000);
    expect(ready?.items).toEqual([
      expect.objectContaining({ id: "tmux", state: "ok" }),
      expect.objectContaining({ id: "cli:codex", state: "ok" }),
    ]);
  });
});

describe("readiness between a board and its machine", () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  /** A board and runner whose runner reports `script` from its check, and whose ssh answers `checked`. */
  async function pair(script: string) {
    const sshCalls: string[][] = [];
    const spawn: SpawnSsh = (args) => {
      sshCalls.push(args);
      return fakeSsh({ out: "checked\n" }).spawn(args);
    };
    const p = await createBoardAndRunner({
      remotes: { "/work/app": "git@github.com:acme/app.git" },
      board: { machines: { spawn, backgroundSshChecks: true } },
      runner: {
        runnerHost: {
          clone: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
          readiness: { platform: "linux", run: () => Promise.resolve({ code: 0, stdout: script, stderr: "" }) },
        },
      },
    });
    stops.push(p.stop);
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
    };
    const machineNow = () => p.board.integrations.machines.list().machines[0]!;
    return { ...p, sshCalls, until, machineNow };
  }
  const loginChecks = (calls: string[][]) => calls.filter((args) => args.at(-1) === "sh -lc 'echo checked'");

  it("checks the ssh login once when the machine is reached, and reuses it for a while", async () => {
    const { board, machine, sshCalls, until, machineNow } = await pair("tmux=yes\nchecked\n");
    await until(() => machineNow().ssh !== null);
    expect(machineNow().ssh).toMatchObject({ state: "ok", target: "100.101.102.103" });
    expect(loginChecks(sshCalls)).toHaveLength(1);
    // Read again within five minutes: not again.
    await board.integrations.machines.check(machine.id);
    // The card asking within a few seconds of that check: the same one.
    await board.request(`/api/machines/${machine.id}/readiness`, { method: "POST" });
    expect(loginChecks(sshCalls)).toHaveLength(1);
  });

  it("reports what the machine found, and turns off a held task's CLI sessions only when it is sure", async () => {
    const { board, machine, until, machineNow } = await pair("tmux=no\nos.id=ubuntu\npm=apt-get\nchecked\n");
    const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const task = board.services.tasks.create({
      projectId: project.id,
      title: "Ship it",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    });
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    await until(() => machineNow().ssh !== null);
    await board.integrations.machines.check(machine.id);
    expect(machineNow()).toMatchObject({
      os: { id: "ubuntu", packageManager: "apt" },
      readiness: [{ id: "tmux", state: "missing", fix: { command: "sudo apt install tmux" } }],
    });
    const options = (await (await board.request(`/api/tasks/${task.id}/session-launch-options`)).json()) as {
      clis: Array<{ harness: string; available: boolean; reason?: string }>;
    };
    expect(options.clis).toContainEqual({
      harness: "claude-code",
      available: false,
      path: null,
      reason: "tmux isn't installed on engine",
    });
  });

  it("leaves a held task's sessions offered when the machine couldn't tell", async () => {
    const { board, machine, until, machineNow } = await pair("tmux=");
    const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const task = board.services.tasks.create({
      projectId: project.id,
      title: "Ship it",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    });
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    await until(() => machineNow().ssh !== null);
    await board.integrations.machines.check(machine.id);
    expect(machineNow().readiness).toEqual([expect.objectContaining({ id: "tmux", state: "unknown" })]);
    const options = (await (await board.request(`/api/tasks/${task.id}/session-launch-options`)).json()) as {
      clis: Array<{ available: boolean }>;
    };
    expect(options.clis.every((cli) => cli.available)).toBe(true);
  });
});

describe.runIf(process.platform !== "win32")("the runner's check that runs too long", () => {
  it("is given up on at its timeout, with what the shell started, and reads as unknown", async () => {
    const sh = shellPath("sh");
    if (!sh) return;
    const dir = mkdtempSync(join(tmpdir(), "readiness-slow-"));
    try {
      // A startup file that never finishes, as a hung one would.
      writeFileSync(join(dir, ".profile"), "sleep 30\n");
      // Short limits: what is under test is that the check is given up on at its limit, not how long that is.
      const found = createReadinessDetector(
        { enabledProviders: () => ["codex"], timeouts: { checkMs: 1_000, sudoMs: 1_000 } },
        { platform: "linux", shell: sh, env: { HOME: dir, USER: "riv", PATH: "/usr/bin:/bin" } },
      );
      const started = Date.now();
      const ready = await found.within(30_000);
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(ready?.items[0]).toMatchObject({ id: "tmux", state: "unknown" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("whether the runner's user can become root without a password", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  /**
   * Runs the check with only fake programs on PATH: `sudo` that lets through what `sudo` lists (`true`, `-l`), `doas`
   * that lets through when given, and `id` that prints `groups`. Nothing real is asked.
   */
  function probe(fakes: { sudo?: string[]; doas?: boolean; groups?: string }): string | null {
    const bin = mkdtempSync(join(tmpdir(), "sudo-probe-"));
    cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
    const fake = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    if (fakes.sudo) {
      fake("sudo", `case "$2" in ${fakes.sudo.map((a) => `${a}) exit 0;;`).join(" ")} *) exit 1;; esac`);
    }
    if (fakes.doas !== undefined) fake("doas", fakes.doas ? "exit 0" : "exit 1");
    fake("id", `echo ${fakes.groups ?? "riv wheel"}`);
    const out = execFileSync("/bin/sh", ["-c", SUDO_CHECK_SCRIPT], { env: { PATH: bin }, encoding: "utf8" });
    return parseSudoCheck(out);
  }

  it("says asks where sudo wants a password for everything", () => {
    expect(probe({ sudo: [] })).toBe("asks");
  });

  it("says passwordless for sudo without one, for all commands or only some (NOPASSWD: /usr/bin/apt)", () => {
    expect(probe({ sudo: ["true"] })).toBe("passwordless");
    expect(probe({ sudo: ["-l"] })).toBe("passwordless");
  });

  it("says passwordless for doas nopass, and for a group whose socket is root", () => {
    expect(probe({ sudo: [], doas: true })).toBe("passwordless");
    expect(probe({ sudo: [], doas: false })).toBe("asks");
    expect(probe({ sudo: [], groups: "riv wheel docker" })).toBe("passwordless");
  });

  it("says none where there is neither sudo nor doas", () => {
    expect(probe({})).toBe("none");
  });
});
