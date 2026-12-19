import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SERVER_LAUNCHER_NAME } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { createContext } from "./context.ts";
import { SESSION_SHARING_FILE, createSessionSharingFile } from "./integrations/fleet/sessionSharing.ts";
import { runShareSessionsCommand } from "./shareSessionsCli.ts";
import { serverConfig } from "./test/serverConfig.ts";

// `<id>-server share-sessions`, on a runner data dir of the test's own, with no runner running.

const configs: Config[] = [];
afterEach(() => {
  for (const config of configs.splice(0)) rmSync(config.homeDir, { recursive: true, force: true });
});

function runnerConfig(): Config {
  const config = serverConfig({ role: "runner" });
  configs.push(config);
  return config;
}

const run = (args: string[], config: Config) => {
  const lines: string[] = [];
  const code = runShareSessionsCommand(args, { config, out: (line) => lines.push(line) });
  return { code, text: lines.join("\n") };
};

describe("share-sessions", () => {
  it("is on until the owner switches it off, and says so with nothing to read yet", () => {
    const config = runnerConfig();
    const { code, text } = run([], config);
    expect(code).toBe(0);
    expect(text).toContain("This machine: on.");
    expect(text).toContain(`${SERVER_LAUNCHER_NAME} share-sessions off`);
    expect(text).toContain("The board: hasn't sent its switch for this machine yet.");
    // Asking writes nothing.
    expect(existsSync(join(config.homeDir, SESSION_SHARING_FILE))).toBe(false);
    expect(existsSync(config.dbPath)).toBe(false);
  });

  it("writes the machine's switch, which the runner reads, and turns it back on", () => {
    const config = runnerConfig();
    const off = run(["off"], config);
    expect(off.code).toBe(0);
    expect(off.text).toContain("off on this machine from now on");
    expect(off.text).toContain("This machine: off.");
    expect(createSessionSharingFile(config.homeDir).read()).toBe(false);
    expect(run(["status"], config).text).toContain("aren't read from elsewhere");

    const on = run(["on"], config);
    expect(on.code).toBe(0);
    expect(on.text).toContain("This machine: on.");
    expect(createSessionSharingFile(config.homeDir).read()).toBe(true);
  });

  it("shows the board's switch beside the machine's, as the board last sent it", () => {
    const config = runnerConfig();
    const ctx = createContext({ ...config, pollers: false });
    ctx.services.workingCopies.setSessionsShared(false);
    ctx.db.close();
    const { text } = run(["status"], config);
    expect(text).toContain("This machine: on.");
    expect(text).toContain("The board: off, as it last sent it");
    expect(text).toContain("aren't read from elsewhere: that takes both switches on");
  });

  it("refuses anything else with its usage", () => {
    const config = runnerConfig();
    for (const args of [["maybe"], ["on", "now"], ["--force"]]) {
      const { code, text } = run(args, config);
      expect(code).toBe(2);
      expect(text).toContain(`${SERVER_LAUNCHER_NAME} share-sessions on`);
    }
    expect(existsSync(join(config.homeDir, SESSION_SHARING_FILE))).toBe(false);
  });
});
