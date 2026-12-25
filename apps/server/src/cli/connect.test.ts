import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, DEFAULT_RUNNER_PORT, brandEnv } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultHomeDir, runnerCommandConfig } from "../config.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import { runConnectCommand } from "./connect.ts";

// Which runner's folder `connect` works on. What it does with a board is in fleet/runner/outward.test.ts.

let user: string;
const said: string[] = [];
// The default folder is under the user's home: a throwaway one here, never the real one.
beforeEach(() => {
  user = mkdtempSync(join(tmpdir(), `${BRAND.id}-connect-`));
  vi.stubEnv("HOME", user);
  vi.stubEnv("USERPROFILE", user);
  for (const key of ["HOME", "PORT", "RUNNER_HOME", "RUNNER_PORT", "BIND", "ROLE", "TOKEN"]) {
    vi.stubEnv(brandEnv(key), undefined);
  }
  said.length = 0;
  vi.spyOn(console, "log").mockImplementation((line: string) => void said.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(user, { recursive: true, force: true });
});

const connection = (name: string) => ({
  url: "http://127.0.0.1:1",
  token: "id.secret",
  board: { instanceId: randomUUID(), name },
});

describe("the runner connect is about", () => {
  const place = (vars: Record<string, string>) => {
    const env = Object.fromEntries(Object.entries(vars).map(([key, value]) => [brandEnv(key), value]));
    const { homeDir, port, role } = runnerCommandConfig(env);
    expect(role).toBe("runner");
    return { homeDir, port };
  };

  it("is the one HOME and PORT name, else RUNNER_HOME and RUNNER_PORT, else the default", () => {
    const [plain, named] = [join(user, "plain"), join(user, "named")];
    expect(place({ HOME: plain, PORT: "5001" })).toEqual({ homeDir: plain, port: 5001 });
    expect(place({ RUNNER_HOME: named, RUNNER_PORT: "5002" })).toEqual({ homeDir: named, port: 5002 });
    expect(place({ HOME: plain, PORT: "5001", RUNNER_HOME: named, RUNNER_PORT: "5002" })).toEqual({
      homeDir: plain,
      port: 5001,
    });
    expect(place({ HOME: " ", PORT: "", RUNNER_HOME: named, RUNNER_PORT: "5002" })).toEqual({
      homeDir: named,
      port: 5002,
    });
    expect(place({})).toEqual({ homeDir: defaultHomeDir("runner", user), port: DEFAULT_RUNNER_PORT });
    expect(readdirSync(user)).toEqual([]);
  });

  it("names the variable that gave a folder no runner may open", () => {
    const old = join(user, "old");
    mkdirSync(old);
    // A list of boards with none that opens is kept from a runner as an old board server's is.
    writeFileSync(join(old, "server.sqlite"), "");
    expect(() => place({ RUNNER_HOME: old })).toThrow(`Unset ${brandEnv("RUNNER_HOME")}`);
    expect(() => place({ HOME: old })).toThrow(`Unset ${brandEnv("HOME")}`);
  });
});

describe("connect status and connect stop", () => {
  it("make no folder, with RUNNER_HOME or without", async () => {
    for (const home of [undefined, join(user, "named")]) {
      vi.stubEnv(brandEnv("RUNNER_HOME"), home);
      expect(await runConnectCommand(["status"])).toBe(1);
      expect(await runConnectCommand(["stop"])).toBe(0);
      expect(await runConnectCommand([])).toBe(2);
    }
    expect(readdirSync(user)).toEqual([]);
  });

  it("read and end the connection in RUNNER_HOME, and leave the default folder's alone", async () => {
    const [named, usual] = [join(user, "named"), defaultHomeDir("runner", user)];
    createConnectionFile(named).write(connection("Test"));
    createConnectionFile(usual).write(connection("Real"));
    vi.stubEnv(brandEnv("RUNNER_HOME"), named);
    await runConnectCommand(["status"]);
    expect(said.join("\n")).toContain("Board: Test");
    expect(await runConnectCommand(["stop"])).toBe(0);
    expect(createConnectionFile(named).read()).toBeNull();
    expect(createConnectionFile(usual).read()?.board.name).toBe("Real");
    // Nothing opened a runner's store in either.
    for (const home of [named, usual]) expect(existsSync(join(home, "data.sqlite"))).toBe(false);
  });
});
