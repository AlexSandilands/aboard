import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createReadinessDetector,
  loginShellEnvironment,
  parseSudoCheck,
  SUDO_CHECK_SCRIPT,
  takeUserPath,
} from "./readiness.ts";

// What a machine is ready for (docs/features/fleet.md#ready-for): the runner's own check of tmux and the CLIs in use.

describe("the runner's check of what a CLI session there would find", () => {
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
});
