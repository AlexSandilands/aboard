import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pushGuardEnv } from "../autopilot/pushGuard.ts";
import { RUN_TOKEN_ENV } from "../mcp/runTokens.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { childEnvironment } from "./childEnv.ts";
import { runHeadlessAgent } from "./headlessAgent.ts";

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

describe("a headless run under a runner service", () => {
  let dir: string | null = null;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it(
    "starts the agent without the service's variables, with the run's token and push guard",
    async () => {
      dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-child-env-`));
      // A stand-in CLI that prints its environment.
      const script = join(dir, "agent.mjs");
      writeFileSync(script, "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.env));\n");
      let cli = script;
      if (process.platform === "win32") {
        cli = join(dir, "agent.cmd");
        writeFileSync(cli, '@node "%~dp0agent.mjs" %*\r\n');
      } else chmodSync(script, 0o755);
      vi.stubEnv(brandEnv("SERVICE"), "1");
      vi.stubEnv(brandEnv("LAUNCHER"), "/opt/runner/current/bin/launcher");
      vi.stubEnv(brandEnv("TOKEN"), "board-secret");
      vi.stubEnv("GIT_CONFIG_PARAMETERS", "'core.hooksPath=/parent/hooks'");

      const stdout = await runHeadlessAgent({
        cli,
        cwd: dir,
        prompt: "",
        args: [],
        timeoutMs: 30_000,
        env: { ...pushGuardEnv("/run/hooks"), [RUN_TOKEN_ENV]: "run-token" },
      });
      const env = JSON.parse(stdout) as Record<string, string>;
      const prefix = brandEnv("").toUpperCase();
      expect(Object.keys(env).filter((key) => key.toUpperCase().startsWith(prefix))).toEqual([RUN_TOKEN_ENV]);
      expect(env[RUN_TOKEN_ENV]).toBe("run-token");
      expect(env.GIT_CONFIG_PARAMETERS).toBe("'core.hooksPath=/run/hooks'");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(env.PATH ?? env.Path).toBeTruthy();
    },
    PROCESS_TEST_TIMEOUT,
  );
});
