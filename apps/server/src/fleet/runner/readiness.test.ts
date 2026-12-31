import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_HARNESSES, LAUNCHABLE_HARNESSES, type ProviderId } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import {
  createReadinessDetector,
  loginShellEnvironment,
  newReadinessChecks,
  parseSudoCheck,
  SUDO_CHECK_SCRIPT,
  takeUserPath,
} from "./readiness.ts";

// What a machine is ready for (docs/features/fleet.md#ready-for): the runner's own check of tmux and the CLIs in use.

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

  it("adds the live items (T3 Code's links) to each read, fresh each time, even on Windows", async () => {
    let state: "ok" | "failing" = "failing";
    const live = () => [{ id: "t3:antigravity-links", group: "t3" as const, state, detail: null, fix: null }];
    const found = createReadinessDetector(
      { enabledProviders: () => [], liveItems: live },
      { platform: "win32", run: () => Promise.reject(new Error("not run")) },
    );
    expect((await found.within(1_000))?.items.at(-1)).toMatchObject({ id: "t3:antigravity-links", state: "failing" });
    // Inside the minute's cache of the rest.
    state = "ok";
    expect((await found.within(1_000))?.items.at(-1)).toMatchObject({ state: "ok" });
  });

  it("is one check for the stores of a runner that look for the same CLIs, kept longer when nothing is missing", async () => {
    let now = 0;
    let out = "tmux=yes\ncli.codex=no\nchecked\n";
    let shells = 0;
    const checks = newReadinessChecks();
    const store = (...enabled: ProviderId[]) =>
      createReadinessDetector(
        { enabledProviders: () => enabled, checks, now: () => now },
        {
          platform: "linux",
          run: () => {
            shells += 1;
            return Promise.resolve({ code: 0, stdout: out, stderr: "" });
          },
        },
      );
    const [first, second, other] = [store("codex"), store("codex"), store("claude-code")];
    const states = async (of: typeof first) => (await of.within(1_000))?.items.map((i) => `${i.id} ${i.state}`);
    expect(await states(first)).toEqual(["tmux ok", "cli:codex missing"]);
    expect(await states(second)).toEqual(["tmux ok", "cli:codex missing"]);
    const one = shells;
    // Another board's CLIs are looked for by themselves, and its answer is its own.
    out = "tmux=yes\ncli.claude-code=yes\nchecked\n";
    expect(await states(other)).toEqual(["tmux ok", "cli:claude-code ok"]);
    expect(shells).toBeGreaterThan(one);

    // What was missing is looked for again after a minute, and what was there after five.
    out = "tmux=yes\ncli.codex=yes\ncli.claude-code=no\nchecked\n";
    now += 61_000;
    expect(await states(second)).toEqual(["tmux ok", "cli:codex ok"]);
    expect(await states(other)).toEqual(["tmux ok", "cli:claude-code ok"]);
    now += 5 * 60_000;
    expect(await states(other)).toEqual(["tmux ok", "cli:claude-code missing"]);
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

  /**
   * A board and runner whose runner reports `script` from its check, and whose login shell finds `found` (tab-separated
   * command and path, a line each) when a session's launch options are asked for there.
   */
  async function pair(script: string, found = "") {
    const p = await createBoardAndRunner({
      runner: {
        detachedSessions: {
          platform: "linux",
          run: (file) => Promise.resolve({ code: 0, stdout: file === "sh" ? found : "", stderr: "" }),
        },
        runnerHost: {
          clone: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
          readiness: { platform: "linux", run: () => Promise.resolve({ code: 0, stdout: script, stderr: "" }) },
        },
      },
    });
    stops.push(p.stop);
    const machineNow = () => p.board.integrations.fleet.list().machines[0]!;
    /** Sets the task's project up on the machine, as the user would, and hands the task to it. */
    const handOver = async (taskId: string) => {
      await p.setUpFor((await p.board.integrations.remoteWork.carried(taskId, p.machine.id)).project);
      await p.board.integrations.fleet.check(p.machine.id);
      await asOwner(() => p.board.integrations.fleetSync.handOver(taskId, p.machine.id, "user"));
    };
    return { ...p, machineNow, handOver };
  }

  it("reports what the machine found, and a held task's CLI sessions say what is missing there", async () => {
    const { board, machine, machineNow, handOver } = await pair("tmux=no\nos.id=ubuntu\npm=apt-get\nchecked\n");
    const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Ship it",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    );
    await handOver(task.id);
    await board.integrations.fleet.check(machine.id);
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
      reason: "tmux isn't installed on engine: install it, or start a T3 Code thread there instead.",
    });
  });

  it("leaves a held task's sessions to what the machine finds when they start, when its check couldn't tell", async () => {
    const found = ["tmux", ...LAUNCHABLE_HARNESSES.map((h) => AGENT_HARNESSES[h].cli)]
      .map((command) => `${command}\t/usr/bin/${command}`)
      .join("\n");
    const { board, machine, machineNow, handOver } = await pair("tmux=", found);
    const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Ship it",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    );
    await handOver(task.id);
    await board.integrations.fleet.check(machine.id);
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

// A Mac's app opened from Finder has macOS's own folders on its PATH and no more, and takes the machine over from the
// background service, which has the login PATH.
describe("the PATH of a server the desktop app starts on a Mac", () => {
  const GUI_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  // Not a shell of this computer, which would add its own folders: one that isn't there says nothing.
  const shell = "/no/such/shell";

  it.skipIf(process.platform === "win32")("finds an agent CLI that only a login shell has on its PATH", async () => {
    const home = mkdtempSync(join(tmpdir(), "login-path-"));
    try {
      const cli = "agent-of-the-login";
      const tools = join(home, "tools");
      mkdirSync(tools);
      writeFileSync(join(home, ".profile"), `export PATH="${tools}:$PATH"\n`);
      writeFileSync(join(tools, cli), "#!/bin/sh\necho found\n");
      chmodSync(join(tools, cli), 0o755);
      const env: NodeJS.ProcessEnv = { HOME: home, PATH: GUI_PATH };
      const start = () => execFileSync(cli, { env, encoding: "utf8", stdio: "pipe" });
      expect(start).toThrow("ENOENT");
      await takeUserPath(env, { platform: "darwin" });
      expect(start()).toBe("found\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("doesn't wait for a shell that hangs", async () => {
    const home = mkdtempSync(join(tmpdir(), "hung-shell-"));
    try {
      const hung = join(home, "hung");
      writeFileSync(hung, "#!/bin/sh\nsleep 60\n");
      chmodSync(hung, 0o755);
      const env: NodeJS.ProcessEnv = { HOME: home, PATH: GUI_PATH };
      const run = () => Promise.resolve({ code: 0, stdout: "path=/of/the/login\n", stderr: "" });
      const from = performance.now();
      await takeUserPath(env, { platform: "darwin", shell: hung, run, timeoutMs: 300 });
      expect(performance.now() - from).toBeLessThan(10_000);
      expect(env.PATH).toBe(`/of/the/login:${GUI_PATH}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("doesn't wait for what a startup file left running", async () => {
    const home = mkdtempSync(join(tmpdir(), "busy-shell-"));
    try {
      const busy = join(home, "busy");
      writeFileSync(busy, '#!/bin/sh\nsleep 20 &\nPATH=/of/the/terminal\neval "$2"\n');
      chmodSync(busy, 0o755);
      const env: NodeJS.ProcessEnv = { HOME: home, PATH: GUI_PATH };
      const run = () => Promise.resolve({ code: 0, stdout: "path=/of/the/login\n", stderr: "" });
      const from = performance.now();
      await takeUserPath(env, { platform: "darwin", shell: busy, run });
      expect(performance.now() - from).toBeLessThan(10_000);
      expect(env.PATH).toBe(`/of/the/terminal:/of/the/login:${GUI_PATH}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the app's own folders last, each once", async () => {
    const env: NodeJS.ProcessEnv = { HOME: "/Users/me", PATH: `${GUI_PATH}:/only/the/app` };
    const run = () => Promise.resolve({ code: 0, stdout: "path=/opt/homebrew/bin:/usr/bin:/bin\n", stderr: "" });
    await takeUserPath(env, { platform: "darwin", shell, run });
    expect(env.PATH).toBe("/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:/only/the/app");
  });

  it("falls back to the folders installers use when the shell doesn't say", async () => {
    const env: NodeJS.ProcessEnv = { HOME: "/Users/me", PATH: GUI_PATH };
    await takeUserPath(env, {
      platform: "darwin",
      shell,
      run: () => Promise.resolve({ code: null, stdout: "", stderr: "" }),
    });
    const folders = env.PATH!.split(":");
    expect(folders).toEqual(expect.arrayContaining(["/Users/me/.local/bin", "/opt/homebrew/bin", "/usr/bin", "/sbin"]));
  });

  it.each(["linux", "win32"] as const)("leaves it alone on %s", async (platform) => {
    const env: NodeJS.ProcessEnv = { HOME: "/home/me", PATH: "/usr/bin" };
    await takeUserPath(env, { platform, run: () => Promise.reject(new Error("not asked")) });
    expect(env.PATH).toBe("/usr/bin");
  });
});
