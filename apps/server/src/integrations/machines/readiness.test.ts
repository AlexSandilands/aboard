import type { MachineRoute, ProviderId } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { checkSsh } from "./index.ts";
import { createReadinessDetector, loginShellEnvironment } from "./readiness.ts";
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
const machine = (routes: MachineRoute[]) => ({ id: "m1", name: "engine", routes });

describe("the board's ssh check of a machine", () => {
  it("passes when a BatchMode login runs the command there", async () => {
    const { spawn, calls } = fakeSsh({ out: "checked\n" });
    await expect(checkSsh(spawn, machine([ssh()]), () => NOW)).resolves.toEqual({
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
    const found = await checkSsh(spawn, machine([ssh("riv@engine", 2222)]), () => NOW);
    expect(found).toMatchObject({
      target: "riv@engine:2222",
      state: "failing",
      fix: { command: "ssh-copy-id -p 2222 riv@engine", where: "here" },
    });
    expect(found.detail).toContain("without asking for a password");
  });

  it("says why for a machine it can't reach, with nothing to copy", async () => {
    const { spawn } = fakeSsh({ err: "ssh: connect to host engine port 22: Connection timed out", code: 255 });
    await expect(checkSsh(spawn, machine([ssh()]), () => NOW)).resolves.toMatchObject({
      state: "failing",
      detail: "ssh riv@engine: connect to host engine port 22: Connection timed out",
      fix: null,
    });
  });

  it("asks to accept a host key it has never seen", async () => {
    const { spawn } = fakeSsh({ err: "Host key verification failed.", code: 255 });
    await expect(checkSsh(spawn, machine([ssh()]), () => NOW)).resolves.toMatchObject({
      state: "failing",
      fix: { command: "ssh riv@engine", where: "here" },
    });
  });

  it("can't tell when ssh won't start here, and has no route to try on a machine without one", async () => {
    const { spawn } = fakeSsh({ code: null, error: "spawn ssh ENOENT" });
    await expect(checkSsh(spawn, machine([ssh()]), () => NOW)).resolves.toMatchObject({ state: "unknown" });
    const direct = fakeSsh({ out: "checked\n" });
    await expect(
      checkSsh(direct.spawn, machine([{ kind: "direct", url: "https://engine.example.com" }]), () => NOW),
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
    ).toEqual({ HOME: "/home/riv", USER: "riv", PATH: "/usr/local/bin:/usr/bin:/bin" });
  });
});
