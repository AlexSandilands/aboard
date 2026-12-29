import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BRAND,
  DEFAULT_RUNNER_PORT,
  FLEET_DESCRIPTOR_PATH,
  FLEET_JOIN_PATH,
  MACHINE_PROTOCOL_VERSION,
  SERVER_LAUNCHER_NAME,
  brandEnv,
  shellWord,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultHomeDir, runnerCommandConfig, serviceConfigs, type Config } from "../config.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import { serviceFileOf } from "../osService/installedService.ts";
import { runSetupCommand } from "../osService/setup.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { connectCommand, runConnectCommand } from "./connect.ts";
import { runShareSessionsCommand } from "./shareSessions.ts";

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
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  said.length = 0;
  vi.spyOn(console, "log").mockImplementation((line: string) => void said.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(user, { recursive: true, force: true });
});

const connection = (name: string) => ({
  url: "http://127.0.0.1:1",
  token: "id.secret",
  board: { instanceId: randomUUID(), name },
});

/** Connects to a board that takes any credential, with no runner running. */
const connectTo = (config: Config) => {
  const info = {
    id: BRAND.id,
    protocolVersion: MACHINE_PROTOCOL_VERSION,
    board: { instanceId: randomUUID(), name: "Work" },
    device: { id: randomUUID(), name: "engine" },
  };
  vi.stubGlobal("fetch", async () => Response.json(info));
  return runConnectCommand(["http://127.0.0.1:1"], {
    config,
    readSecret: () => Promise.resolve({ secret: "id.secret", shown: false }),
    out: (line) => void said.push(line),
  });
};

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

describe.skipIf(process.platform === "win32")(
  "from a bare shell, with the service installed in a folder of its own",
  () => {
    let own: string;
    beforeEach(() => {
      own = join(user, "own");
      installed({ [brandEnv("HOME")]: own, [brandEnv("PORT")]: "4555" });
    });
    const installed = (settings: Record<string, string>) => {
      const environment = { PATH: "/usr/bin", ...settings };
      const at = { platform: process.platform, userHome: homedir(), env: {} };
      const file = serviceFileOf({ command: ["/opt/x"], environment, logFile: "/l" }, at);
      mkdirSync(dirname(file.path), { recursive: true });
      writeFileSync(file.path, file.contents);
    };

    it("says to start the service with the settings it has, which a plain install would drop", async () => {
      const [home, port] = [brandEnv("HOME"), brandEnv("PORT")];
      const howTo = async () => {
        said.length = 0;
        await runConnectCommand(["stop"]);
        expect(await connectTo(runnerCommandConfig())).toBe(0);
        return /`(.*service install)`/.exec(said.join("\n"))?.[1];
      };
      const install = `${SERVER_LAUNCHER_NAME} service install`;
      expect(await howTo()).toBe(`${home}=${shellWord(own)} ${port}=4555 ${install}`);
      // The default folder, and only the port is its own.
      installed({ [port]: "4555", [brandEnv("RELEASE_URL")]: "http://files.test/a b" });
      expect(await howTo()).toBe(`${port}=4555 ${brandEnv("RELEASE_URL")}='http://files.test/a b' ${install}`);
      vi.stubEnv(brandEnv("RELEASE_URL"), "http://files.test/a b");
      vi.stubEnv(port, "4555");
      expect(await howTo()).toBe(install);
      // A shell set up for another runner: the service keeps its own port, the default one too.
      vi.stubEnv(port, "4600");
      expect(await howTo()).toBe(`${port}=4555 ${install}`);
      installed({});
      expect(await howTo()).toBe(`${port}=${DEFAULT_RUNNER_PORT} ${install}`);
    });

    it("is about the service's runner, unless the shell names another", () => {
      expect(runnerCommandConfig()).toMatchObject({ homeDir: own, port: 4555 });
      // So the plain command is the one to say, and to name the folder where it goes elsewhere.
      expect(connectCommand("stop", own)).toBe(`\`${SERVER_LAUNCHER_NAME} connect stop\``);
      expect(connectCommand("stop", defaultHomeDir("runner", user))).toContain("set to");
      vi.stubEnv(brandEnv("PORT"), "4600");
      expect(runnerCommandConfig()).toMatchObject({ homeDir: own, port: 4600 });
      const named = join(user, "named");
      vi.stubEnv(brandEnv("RUNNER_HOME"), named);
      expect(runnerCommandConfig().homeDir).toBe(named);
      expect(connectCommand("stop", own)).toContain(`set to ${own}`);
    });

    it("reads, joins and ends that runner's connection, and never makes a second machine", async () => {
      createConnectionFile(own).write(connection("Own"));
      expect(await runConnectCommand(["status"])).toBe(1);
      expect(said.join("\n")).toContain("Board: Own");
      // Another board: it is this machine that is refused, not a new one in the default folder that joins.
      vi.stubGlobal("fetch", async () =>
        Response.json({ id: BRAND.id, instanceId: randomUUID(), protocolVersion: MACHINE_PROTOCOL_VERSION }),
      );
      expect(await runConnectCommand(["http://127.0.0.1:1", "K7P4-9QXM"])).toBe(1);
      expect(said.join("\n")).toContain("another board (Own)");
      expect(said.at(-1)).toContain(`\`${SERVER_LAUNCHER_NAME} connect stop\`.`);
      expect(await runConnectCommand(["stop"])).toBe(0);
      expect(createConnectionFile(own).read()).toBeNull();
      expect(runShareSessionsCommand(["off"])).toBe(0);
      expect(existsSync(join(own, "share-sessions.json"))).toBe(true);
      expect(existsSync(defaultHomeDir("runner", user))).toBe(false);
    });

    it("setup finds that runner too", async () => {
      createConnectionFile(own).write({ ...connection("Own"), url: "https://cortex.example.com" });
      expect(await runSetupCommand(["this-machine"])).toBe(1);
      expect(said.join("\n")).toContain("works for Own");
    });
  },
);

// On Windows each connection file that is written starts PowerShell, to make it the user's alone (privateFile.ts).
describe("connect status and connect stop", { timeout: PROCESS_TEST_TIMEOUT }, () => {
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

describe("what connect and setup say to run next, with only RUNNER_HOME set", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let named: string;
  beforeEach(() => {
    named = join(user, "named");
    vi.stubEnv(brandEnv("RUNNER_HOME"), named);
    vi.stubEnv(brandEnv("RUNNER_PORT"), "5002");
  });

  it("starts the runner that was connected, not the background service's", async () => {
    expect(await connectTo(runnerCommandConfig())).toBe(0);
    expect(createConnectionFile(named).read()?.board.name).toBe("Work");
    expect(said.join("\n")).toContain(
      `\`${SERVER_LAUNCHER_NAME} --runner\`, with ${brandEnv("HOME")} set to ${named} and ${brandEnv("PORT")} to 5002`,
    );
    expect(said.join("\n")).not.toContain("service install");
  });

  it("asks a runner that runs there for its name, and leaves its database alone", async () => {
    // The desktop app's may be of another version, whose database this one would migrate under it.
    mkdirSync(named);
    writeFileSync(join(named, "server.json"), JSON.stringify({ pid: 1, url: "http://127.0.0.1:5002" }));
    const answers: Record<string, unknown> = {
      "/api/health": { ok: true, id: BRAND.id, version: "9.9.9", role: "runner" },
      [FLEET_DESCRIPTOR_PATH]: {
        id: BRAND.id,
        instanceId: randomUUID(),
        name: "engine",
        version: "9.9.9",
        protocolVersion: MACHINE_PROTOCOL_VERSION,
        role: "runner",
        capabilities: [],
        paired: false,
      },
      [FLEET_JOIN_PATH]: { id: BRAND.id, instanceId: randomUUID(), protocolVersion: MACHINE_PROTOCOL_VERSION },
    };
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        sent.push(JSON.parse(init.body as string));
        return Response.json({ error: { code: "FORBIDDEN", message: "That code doesn't work." } }, { status: 403 });
      }
      const { pathname } = new URL(url);
      return pathname in answers ? Response.json(answers[pathname]) : new Response(null, { status: 404 });
    });
    expect(await runConnectCommand(["http://127.0.0.1:1", "K7P4-9QXM"])).toBe(1);
    expect(sent).toMatchObject([{ code: "K7P4-9QXM", machine: { name: "engine" } }]);
    expect(existsSync(join(named, "data.sqlite"))).toBe(false);
  });

  it("still names the service for the service's own runner", async () => {
    vi.stubEnv(brandEnv("RUNNER_HOME"), undefined);
    expect(await connectTo(runnerCommandConfig())).toBe(0);
    expect(said.join("\n")).toContain(`\`${SERVER_LAUNCHER_NAME} service install\` starts it`);
  });

  it("ends the service runner's connection, not the one in RUNNER_HOME", async () => {
    const usual = defaultHomeDir("runner", user);
    createConnectionFile(named).write(connection("Test"));
    createConnectionFile(usual).write({ ...connection("Real"), url: "https://cortex.example.com" });
    const stop = `\`${SERVER_LAUNCHER_NAME} connect stop\` with ${brandEnv("HOME")} set to ${usual}`;

    expect(await runSetupCommand(["this-machine"])).toBe(1);
    expect(said.join("\n")).toContain("works for Real");
    expect(said.join("\n")).toContain(stop);

    // As setup runs connect.
    said.length = 0;
    expect(await connectTo(serviceConfigs().runner)).toBe(1);
    expect(said.join("\n")).toContain("another board (Real)");
    expect(said.join("\n")).toContain(stop);

    // And following it does that.
    vi.stubEnv(brandEnv("HOME"), usual);
    expect(await runConnectCommand(["stop"])).toBe(0);
    expect(createConnectionFile(usual).read()).toBeNull();
    expect(createConnectionFile(named).read()?.board.name).toBe("Test");
  });
});
