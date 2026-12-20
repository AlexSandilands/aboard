import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { folderGuardEnv } from "../sail/pushGuard.ts";
import { RUN_TOKEN_ENV } from "../mcp/runTokens.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { childEnvironment } from "./childEnv.ts";
import { runClaude } from "./agents/claudeCli.ts";
import { runHeadlessAgent } from "./agents/headlessAgent.ts";
import { spawnTerminal } from "./terminal.ts";

const GUARD = "'core.hooksPath=/guard/hooks'";

describe("childEnvironment", () => {
  it("drops the board's own variables and inherited git config, and keeps the rest", () => {
    const env = childEnvironment(
      {},
      {
        PATH: "/bin",
        HOME: "/home/me",
        GIT_CONFIG_GLOBAL: "/home/me/.gitconfig",
        [brandEnv("TOKEN")]: "secret",
        [brandEnv("SERVICE")]: "1",
        [brandEnv("LAUNCHER")]: "/opt/launcher",
        GIT_CONFIG_PARAMETERS: "'core.hooksPath=/parent/hooks'",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/parent/hooks",
        UNSET: undefined,
      },
    );
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/me", GIT_CONFIG_GLOBAL: "/home/me/.gitconfig" });
  });

  it("keeps the run's own values, the push guard and the run token included", () => {
    const env = childEnvironment(
      { GIT_CONFIG_PARAMETERS: GUARD, [RUN_TOKEN_ENV]: "run", [brandEnv("TASK_ID")]: "t1" },
      { PATH: "/bin", GIT_CONFIG_PARAMETERS: "'user.name=Parent'", [brandEnv("TOKEN")]: "secret" },
    );
    expect(env).toEqual({
      PATH: "/bin",
      GIT_CONFIG_PARAMETERS: GUARD,
      [RUN_TOKEN_ENV]: "run",
      [brandEnv("TASK_ID")]: "t1",
    });
  });

  it("compares names case-insensitively, as Windows does", () => {
    const env = childEnvironment(
      {},
      { Path: "C:\\bin", [brandEnv("HOME").toLowerCase()]: "C:\\x", git_config_parameters: "'a=b'" },
    );
    expect(env).toEqual({ Path: "C:\\bin" });
  });
});

describe("processes started under a runner service", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-child-env-`));
    vi.stubEnv(brandEnv("SERVICE"), "1");
    vi.stubEnv(brandEnv("LAUNCHER"), "/opt/runner/current/bin/launcher");
    vi.stubEnv(brandEnv("TOKEN"), "board-secret");
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'core.hooksPath=/parent/hooks'");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** A stand-in CLI that prints its environment. */
  function envPrinter(): string {
    const script = join(dir, "agent.mjs");
    writeFileSync(script, "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.env));\n");
    if (process.platform !== "win32") {
      chmodSync(script, 0o755);
      return script;
    }
    const shim = join(dir, "agent.cmd");
    writeFileSync(shim, '@node "%~dp0agent.mjs" %*\r\n');
    return shim;
  }
  const prefix = brandEnv("").toUpperCase();
  const brandNames = (env: Record<string, string>) =>
    Object.keys(env).filter((k) => k.toUpperCase().startsWith(prefix));

  it(
    "starts a headless agent without the service's variables, with the run's token and push guard",
    async () => {
      const stdout = await runHeadlessAgent({
        cli: envPrinter(),
        cwd: dir,
        prompt: "",
        args: [],
        timeoutMs: 30_000,
        env: { ...folderGuardEnv("/run/hooks"), [RUN_TOKEN_ENV]: "run-token" },
      });
      const env = JSON.parse(stdout) as Record<string, string>;
      expect(brandNames(env)).toEqual([RUN_TOKEN_ENV]);
      expect(env[RUN_TOKEN_ENV]).toBe("run-token");
      expect(env.GIT_CONFIG_PARAMETERS).toBe("'core.hooksPath=/run/hooks'");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(env.PATH ?? env.Path).toBeTruthy();
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "gives a CLI started without an environment of its own (a review, a model scan) none of them either",
    async () => {
      const stdout = await runClaude({ cli: envPrinter(), cwd: dir, prompt: "", args: [], timeoutMs: 30_000 });
      const env = JSON.parse(stdout) as Record<string, string>;
      expect(brandNames(env)).toEqual([]);
      expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
      expect(env.PATH ?? env.Path).toBeTruthy();
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "opens a terminal without them",
    async () => {
      const out = join(dir, "env.json");
      const script = `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))`;
      // Not started in `dir`: on Windows the detached terminal keeps its cwd busy for a while after it wrote the
      // file, and removing `dir` then fails with EPERM (CI 591).
      await spawnTerminal({ file: process.execPath, args: ["-e", script], cwd: tmpdir() });
      await vi.waitFor(() => expect(existsSync(out) && readFileSync(out, "utf8").endsWith("}")).toBe(true), {
        timeout: 30_000,
      });
      const env = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
      expect(brandNames(env)).toEqual([]);
      expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    },
    PROCESS_TEST_TIMEOUT,
  );
});
