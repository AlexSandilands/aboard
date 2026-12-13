import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, DEFAULT_CORTEX_PORT, DEFAULT_RUNNER_PORT, DEFAULT_SERVER_PORT, brandEnv } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { defaultHomeDir, loadConfig } from "./config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-config-`));
  dirs.push(home);
  return { [brandEnv("HOME")]: home, [brandEnv("WEB_DIST")]: join(home, "web"), ...extra };
}

describe("loadConfig", () => {
  it("is a board that serves its web app by default", () => {
    const config = loadConfig(env());
    expect(config.role).toBe("board");
    expect(config.webDist).not.toBeNull();
  });

  it("is a runner with no web app when started with --runner or the role env var", () => {
    for (const config of [loadConfig(env(), ["--runner"]), loadConfig(env({ [brandEnv("ROLE")]: "runner" }))]) {
      expect(config.role).toBe("runner");
      expect(config.webDist).toBeNull();
    }
  });

  it("gives a runner its own default data dir and port, so it can run beside a board", () => {
    expect(defaultHomeDir("board", "/home/u")).toBe(join("/home/u", `.${BRAND.id}`));
    expect(defaultHomeDir("runner", "/home/u")).toBe(join("/home/u", `.${BRAND.id}-runner`));
    expect(loadConfig(env()).port).toBe(DEFAULT_SERVER_PORT);
    expect(loadConfig(env(), ["--runner"]).port).toBe(DEFAULT_RUNNER_PORT);
    expect(loadConfig(env({ [brandEnv("PORT")]: "5000" }), ["--runner"]).port).toBe(5000);
  });

  it("is a cloud server with no web app, hosted runner or address beyond this machine", () => {
    const cortex = (extra: Record<string, string> = {}) => loadConfig(env({ [brandEnv("ROLE")]: "cortex", ...extra }));
    const config = cortex();
    expect(config).toMatchObject({ role: "cortex", port: DEFAULT_CORTEX_PORT, webDist: null, bind: "loopback" });
    expect(config.hostedRunnerPort).toBeUndefined();
    expect(defaultHomeDir("cortex", "/home/u")).toBe(join("/home/u", `.${BRAND.id}-cortex`));
    // It has no sign-in yet, so a network address would give the board to anyone.
    expect(() => cortex({ [brandEnv("BIND")]: "private" })).toThrow(/runner/);
  });

  it("keeps a cloud server out of every agent app's folder, whatever the environment says", () => {
    const config = loadConfig(
      env({
        [brandEnv("ROLE")]: "cortex",
        [brandEnv("USER_HOME")]: "/home/u",
        CLAUDE_CONFIG_DIR: "/home/u/.claude",
        COPILOT_HOME: "/home/u/.copilot",
        CODEX_HOME: "/home/u/.codex",
        T3CODE_HOME: "/home/u/.t3",
      }),
    );
    const folders = [
      config.userHome,
      config.t3Home,
      ...Object.values(config.harnessHomes),
      ...Object.values(config.sessionDirs),
    ];
    expect(folders.filter((folder) => !folder.startsWith(config.homeDir))).toEqual([]);
  });

  it("refuses an unknown role rather than starting as a board", () => {
    expect(() => loadConfig(env({ [brandEnv("ROLE")]: "engine" }))).toThrow(/board, runner, cortex/);
  });

  it("listens on this machine only, unless a runner is told to listen for a board elsewhere", () => {
    expect(loadConfig(env()).bind).toBe("loopback");
    expect(loadConfig(env(), ["--runner"]).bind).toBe("loopback");
    expect(loadConfig(env({ [brandEnv("BIND")]: "private" }), ["--runner"]).bind).toBe("private");
    // A board has no auth to put in front of the network.
    expect(() => loadConfig(env({ [brandEnv("BIND")]: "private" }))).toThrow(/runner/);
    expect(() => loadConfig(env({ [brandEnv("BIND")]: "0.0.0.0" }), ["--runner"])).toThrow(/loopback or private/);
  });
});
