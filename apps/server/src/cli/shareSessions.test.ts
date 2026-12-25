import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, SERVER_LAUNCHER_NAME, brandEnv } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultHomeDir, type Config } from "../config.ts";
import { createContext } from "../context.ts";
import { SESSION_SHARING_FILE, createSessionSharingFile } from "../fleet/runner/sessionSharing.ts";
import { runShareSessionsCommand } from "./shareSessions.ts";
import { serverConfig } from "../test/serverConfig.ts";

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

describe("share-sessions with only RUNNER_HOME set", () => {
  let user: string;
  let named: string;
  const said: string[] = [];
  // The default folder is under the user's home: a throwaway one here, never the real one.
  beforeEach(() => {
    user = mkdtempSync(join(tmpdir(), `${BRAND.id}-share-sessions-`));
    named = join(user, "named");
    vi.stubEnv("HOME", user);
    vi.stubEnv("USERPROFILE", user);
    for (const key of ["HOME", "PORT", "RUNNER_PORT", "BIND", "ROLE", "TOKEN"]) vi.stubEnv(brandEnv(key), undefined);
    vi.stubEnv(brandEnv("RUNNER_HOME"), named);
    said.length = 0;
    vi.spyOn(console, "log").mockImplementation((line: string) => void said.push(line));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(user, { recursive: true, force: true });
  });

  it("makes no folder for status, with the variable or without", () => {
    expect(runShareSessionsCommand([])).toBe(0);
    vi.stubEnv(brandEnv("RUNNER_HOME"), undefined);
    expect(runShareSessionsCommand(["status"])).toBe(0);
    expect(readdirSync(user)).toEqual([]);
  });

  it("switches the runner in that folder, and makes no default one", () => {
    expect(runShareSessionsCommand(["off"])).toBe(0);
    expect(createSessionSharingFile(named).read()).toBe(false);
    expect(runShareSessionsCommand(["on"])).toBe(0);
    expect(createSessionSharingFile(named).read()).toBe(true);
    // Not the whole home: on Windows, restricting the file starts PowerShell, which makes AppData there.
    expect(existsSync(defaultHomeDir("runner", user))).toBe(false);
  });

  it("leaves the default folder's switch and store alone", () => {
    const usual = defaultHomeDir("runner", user);
    mkdirSync(usual);
    createSessionSharingFile(usual).write(false);
    // Opened, it would fail: it is no database.
    writeFileSync(join(usual, "data.sqlite"), "untouched");
    const before = readdirSync(usual);
    expect(runShareSessionsCommand(["on"])).toBe(0);
    expect(runShareSessionsCommand(["status"])).toBe(0);
    expect(said.join("\n")).toContain("This machine: on.");
    expect(said.join("\n")).toContain("hasn't sent its switch");
    expect(createSessionSharingFile(usual).read()).toBe(false);
    expect(readdirSync(usual)).toEqual(before);
  });
});
