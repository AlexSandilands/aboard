import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultHomeDir, type Config } from "../config.ts";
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
  it("is on until the owner switches it off, which the runner reads, and turns it back on", () => {
    const config = runnerConfig();
    expect(run([], config)).toMatchObject({ code: 0, text: expect.stringContaining("This machine: on.") });
    // Asking writes nothing.
    expect(existsSync(join(config.homeDir, SESSION_SHARING_FILE))).toBe(false);
    expect(existsSync(config.dbPath)).toBe(false);

    expect(run(["off"], config)).toMatchObject({ code: 0, text: expect.stringContaining("This machine: off.") });
    expect(createSessionSharingFile(config.homeDir).read()).toBe(false);
    expect(run(["on"], config)).toMatchObject({ code: 0, text: expect.stringContaining("This machine: on.") });
    expect(createSessionSharingFile(config.homeDir).read()).toBe(true);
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

  it("switches the runner in that folder, and neither makes nor touches the default one", () => {
    const usual = defaultHomeDir("runner", user);
    expect(runShareSessionsCommand(["off"])).toBe(0);
    expect(createSessionSharingFile(named).read()).toBe(false);
    // Not the whole home: on Windows, restricting the file starts PowerShell, which makes AppData there.
    expect(existsSync(usual)).toBe(false);

    mkdirSync(usual);
    createSessionSharingFile(usual).write(false);
    // Opened, it would fail: it is no database.
    writeFileSync(join(usual, "data.sqlite"), "untouched");
    const before = readdirSync(usual);
    expect(runShareSessionsCommand(["on"])).toBe(0);
    expect(runShareSessionsCommand(["status"])).toBe(0);
    expect(said.join("\n")).toContain("hasn't sent its switch");
    expect(createSessionSharingFile(named).read()).toBe(true);
    expect(createSessionSharingFile(usual).read()).toBe(false);
    expect(readdirSync(usual)).toEqual(before);
  });
});
