import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BRAND,
  JOIN_ONLY_EXIT_CODE,
  JOIN_ONLY_FLAG,
  JOIN_PORT_FLAG,
  SYSTEMD_UNIT,
  ServiceSwitches,
  brandEnv,
} from "@repo/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openDatabase } from "../db/database.ts";
import type { StoredConnection } from "../fleet/runner/connectionFile.ts";
import { JoinError } from "../fleet/runner/join.ts";
import type { ServiceDeps } from "./cli.ts";
import { systemdUnit } from "./definitions.ts";
import { dataRefusal, defaultDeps, runJoinHereCommand, type JoinHereDeps } from "./joinHere.ts";

const URL = "https://cortex.example.com";
/** Another board of the server. */
const SECOND = randomUUID();
const CODE = "K7P4-9QXM";
const RUNNER = "http://127.0.0.1:4318";
const board = randomUUID();
const TAILNET = "http://100.64.0.1:4319";

const connectionTo = (instanceId: string, url = URL): StoredConnection => ({
  url,
  token: "old.secret",
  board: { instanceId, name: "Work" },
});

interface Computer {
  platform?: NodeJS.Platform;
  /** The runner that answers here, and whether the background service runs it. */
  runner?: {
    version: string;
    service: boolean;
    /** From before runners connect by themselves. */ tooOld?: boolean;
  } | null;
  /** The service runs, though the runner that answers may not be its own; as `runner.service` unless said. */
  serviceActive?: boolean;
  /** What `pgrep` exits with for the service's process: 0 while something runs on it. */
  pgrep?: number;
  connection?: StoredConnection | null;
  switches?: Partial<ServiceSwitches>;
  /** This computer's own Cortex answers. */
  cortex?: boolean;
  /** Commands of the OS that fail, by how they start. */
  fails?: string[];
  dataRefusal?: string;
  /** What the board does with the code. */
  code?: "good" | "expired";
  noBoard?: boolean;
  /** Whether the board it works for still takes its credential; true unless said. */
  credentialWorks?: boolean | null;
  /** The boards that answer at an address, instead of the one at every address. */
  boards?: Record<string, string>;
  /** The service runs, but its file isn't where this shell looks. */
  noServiceFile?: boolean;
  /** launchd has the agent loaded, and it has ended. */
  ended?: boolean;
  /** Only the desktop app is installed. */
  noCommand?: boolean;
}

/** A computer in some state: records what changed it, in order. */
function computer(state: Computer = {}) {
  let runner = state.runner ?? null;
  let active = state.serviceActive ?? runner?.service ?? false;
  let connection = state.connection ?? null;
  let switches = ServiceSwitches.parse(state.switches ?? {});
  const changes: string[] = [];
  const lines: string[] = [];
  const files = new Map<string, string>();
  const service: ServiceDeps = {
    platform: state.platform ?? "linux",
    env: { PATH: "/usr/bin" },
    userHome: "/home/u",
    uid: 501,
    user: "u",
    serverCommand: ["/home/u/.local/bin/server"],
    dataDir: "/home/u/.runner",
    run: (command, args) => {
      const line = [command, ...args].join(" ");
      if (state.fails?.some((prefix) => line.startsWith(prefix))) return { status: 1, stdout: "", stderr: "No bus" };
      if (/ restart | bootstrap /.test(line)) {
        changes.push("service started");
        active = true;
        runner = { version: BRAND.version, service: true };
      }
      if (line.includes("is-active")) return { status: 0, stdout: active ? "active" : "inactive", stderr: "" };
      if (line.includes("MainPID")) return { status: 0, stdout: active ? "100\n" : "0\n", stderr: "" };
      if (command === "pgrep")
        return { status: args.at(-1) === "100" ? (state.pgrep ?? 1) : 2, stdout: "", stderr: "" };
      // The agent itself, not the user's desktop session.
      if (/launchctl print .*\//.test(line) && line.includes(`${BRAND.id}.runner`)) {
        return {
          status: active ? 0 : 113,
          stdout: state.ended ? "\tstate = not running\n" : "\tstate = running\n\tpid = 100\n",
          stderr: "",
        };
      }
      return { status: 0, stdout: "yes", stderr: "" };
    },
    writeFile: (path, contents) => void files.set(path, contents),
    mkdir: () => {},
    removeFile: (path) => void files.delete(path),
    exists: (path) => files.has(path) || (active && !state.noServiceFile),
    readFile: (path) => files.get(path) ?? null,
    runnerUrl: async () => (runner ? RUNNER : null),
    runnerPid: async () => (runner ? (runner.service ? 100 : 200) : null),
    update: () => null,
    cortexUrl: async () => (state.cortex ? "http://127.0.0.1:4319" : null),
    switches: () => switches,
    setSwitches: (next) => {
      switches = next;
      changes.push("switches");
    },
    sleep: async () => {},
    out: (line) => lines.push(line),
  };
  const deps: JoinHereDeps = {
    service,
    board: async (url) => {
      if (state.noBoard) throw new JoinError(`Nothing answers at ${url}.`);
      const instanceId = state.boards ? state.boards[url.replace(/\/$/, "")] : board;
      if (!instanceId) throw new JoinError(`Nothing answers at ${url}.`);
      return { instanceId };
    },
    credentialWorks: async () => state.credentialWorks ?? (state.credentialWorks === null ? null : true),
    hasCommand: () => !state.noCommand,
    connect: async (args) => {
      changes.push(`connect ${args.join(" ")}`);
      if (state.code === "expired") {
        lines.push("That code doesn't work.");
        return 1;
      }
      // As the real one: the credential goes only to the address it is saved for, and the board wants it while it works.
      if (connection && connection.url !== args[0] && state.credentialWorks !== false) {
        lines.push("This machine is engine on the board, and its credential still works.");
        return 1;
      }
      connection = { ...connectionTo(board, args[0]), token: "new.secret" };
      return 0;
    },
    connection: () => connection,
    runner: async () => (runner ? { version: runner.version, connects: !runner.tooOld } : null),
    dataRefusal: () => state.dataRefusal ?? null,
    disconnect: "`connect stop`",
    cortexPort: 4319,
  };
  const check = () => runJoinHereCommand(["--check", URL], deps);
  const joins = () => runJoinHereCommand([URL, CODE], deps);
  return { deps, check, joins, changes, lines, switches: () => switches };
}

const JOINED = `connect ${URL} ${CODE}`;

describe("a computer that may join", () => {
  it("gets the service first, and uses the code last", async () => {
    const { check, joins, changes } = computer();
    expect(await check()).toBe(0);
    expect(changes).toEqual([]);
    expect(await joins()).toBe(0);
    expect(changes).toEqual(["service started", JOINED]);
  });

  it.each<[string, Computer, string]>([
    ["this version", { runner: { version: BRAND.version, service: true } }, "installed beside it"],
    // Whether or not runs are going on: starting it again would end them, for a code that may turn out expired.
    [
      "an older version",
      { runner: { version: "0.0.0-old", service: true }, pgrep: 0 },
      `updates it to ${BRAND.version}`,
    ],
  ])("only joins where the service runs %s, which isn't started again", async (version, state, line) => {
    const { check, joins, changes, lines } = computer(state);
    expect(await check()).toBe(0);
    expect(await joins()).toBe(0);
    expect(changes).toEqual([JOINED]);
    expect(lines.join("\n").includes(line)).toBe(version === "an older version");
    const expired = computer({ ...state, code: "expired" });
    expect(await expired.joins()).toBe(1);
    expect(expired.changes).toEqual([JOINED]);
  });

  it.each<NodeJS.Platform>(["linux", "darwin"])(
    "gets a runner too old to connect by itself updated first on %s, once nothing runs on it",
    async (platform) => {
      const old = { platform, runner: { version: "0.0.0-old", service: true, tooOld: true } };
      const idle = computer(old);
      expect(await idle.check()).toBe(0);
      expect(await idle.joins()).toBe(0);
      expect(idle.changes).toEqual(["service started", JOINED]);
      // Something runs, or there is no pgrep to tell.
      for (const pgrep of [0, 127]) {
        const busy = computer({ ...old, pgrep });
        expect(await busy.check()).toBe(1);
        expect(await busy.joins()).toBe(1);
        expect(busy.changes).toEqual([]);
        expect(busy.lines.at(-1)).toContain("Paste the line again when nothing does");
        expect(busy.lines.at(-1)).toContain(
          platform === "linux" ? "`systemctl --user stop " : "`launchctl bootout gui/501/",
        );
      }
    },
  );

  it.each<[string, Computer]>([
    ["doesn't answer", { serviceActive: true }],
    ["is switched off", { serviceActive: true, switches: { runner: false } }],
  ])("starts the service again when its runner %s only once nothing runs on it", async (_, state) => {
    const idle = computer(state);
    expect(await idle.joins()).toBe(0);
    expect(idle.changes.filter((change) => change !== "switches")).toEqual(["service started", JOINED]);
    const busy = computer({ ...state, pgrep: 0 });
    expect(await busy.check()).toBe(1);
    expect(await busy.joins()).toBe(1);
    expect(busy.changes).toEqual([]);
    expect(busy.lines.at(-1)).toContain("doesn't answer, and starting it again now could end what runs on it");
  });

  it("starts a launchd agent again that is loaded and has ended", async () => {
    const { joins, changes } = computer({ platform: "darwin", serviceActive: true, ended: true, pgrep: 0 });
    expect(await joins()).toBe(0);
    expect(changes).toEqual(["service started", JOINED]);
  });

  it("joins with a runner that isn't the service's, and installs nothing beside it", async () => {
    // The desktop app's, of a version of its own.
    const app = computer({ runner: { version: "0.0.0-app", service: false }, fails: ["systemctl --user show"] });
    expect(await app.check()).toBe(JOIN_ONLY_EXIT_CODE);
    expect(await app.joins()).toBe(0);
    expect(app.changes).toEqual([JOINED]);
    expect(app.lines.join("\n")).toContain("no background service is installed");
  });

  it.each<[string, Computer, string]>([
    ["switched off", { switches: { runner: false } }, "stays switched off"],
    ["waiting for it to end", {}, "the background service's takes over"],
  ])("joins with the app's runner while the service runs with its own %s", async (_, state, line) => {
    const { check, joins, changes, lines, switches } = computer({
      ...state,
      runner: { version: "0.0.0-app", service: false },
      serviceActive: true,
    });
    expect(await check()).toBe(JOIN_ONLY_EXIT_CODE);
    expect(await joins()).toBe(0);
    expect(changes).toEqual([JOINED]);
    expect(switches().runner).toBe(state.switches?.runner ?? true);
    expect(lines.join("\n")).toContain(line);
  });

  it("keeps the service's runner that was switched off and is still ending its runs", async () => {
    const { check, joins, changes, switches } = computer({
      runner: { version: BRAND.version, service: true },
      switches: { runner: false },
    });
    expect(await check()).toBe(0);
    expect(await joins()).toBe(0);
    expect(changes).toEqual(["switches", JOINED]);
    expect(switches().runner).toBe(true);
  });

  it("installs nothing when it may only join and the app's runner has gone since the check", async () => {
    const { deps, changes, lines } = computer();
    expect(await runJoinHereCommand([JOIN_ONLY_FLAG, URL, CODE], deps)).toBe(1);
    expect(changes).toEqual([]);
    expect(lines.at(-1)).toContain("the code wasn't used");
    const app = computer({ runner: { version: "0.0.0-app", service: false } });
    expect(await runJoinHereCommand([JOIN_ONLY_FLAG, URL, CODE], app.deps)).toBe(0);
    expect(app.changes).toEqual([JOINED]);
  });

  it("may work for the same board already, and joins it again", async () => {
    const { check, joins, changes } = computer({
      runner: { version: BRAND.version, service: true },
      connection: connectionTo(board),
    });
    expect(await check()).toBe(0);
    expect(await joins()).toBe(0);
    expect(changes).toEqual([JOINED]);
  });

  it("joins the same board at another address once its credential there is revoked", async () => {
    const { joins, changes } = computer({
      runner: { version: BRAND.version, service: true },
      connection: connectionTo(board, TAILNET),
      credentialWorks: false,
    });
    expect(await joins()).toBe(0);
    expect(changes).toEqual([JOINED]);
  });

  it("is told by the board what to do when the address it had doesn't answer, not to get code after code", async () => {
    const { joins, lines } = computer({
      runner: { version: BRAND.version, service: true },
      connection: connectionTo(board, TAILNET),
      credentialWorks: null,
    });
    expect(await joins()).toBe(1);
    expect(lines.at(-2)).toContain("its credential still works");
    expect(lines.at(-1)).toContain("Once that is put right");
  });

  it.each<[string, Computer]>([
    ["this board at another address", { connection: connectionTo(board, TAILNET) }],
    ["another board of this server", { connection: connectionTo(randomUUID()) }],
    ["another board of this server, switched off", { connection: connectionTo(SECOND), switches: { runner: false } }],
  ])("works for %s and runs no runner: gets one, and keeps the code", async (_, state) => {
    const { check, joins, changes, lines, switches } = computer(state);
    expect(await check()).toBe(0);
    expect(changes).toEqual([]);
    expect(await joins()).toBe(0);
    expect(changes.filter((change) => change !== "switches")).toEqual(["service started"]);
    expect(switches().runner).toBe(true);
    expect(lines.at(-1)).toContain("the code wasn't needed");
    // Only the same board at another address has an address to change.
    expect(lines.at(-1)!.includes("revoke its credential")).toBe(state.connection!.url === TAILNET);
  });

  it("gets its runner switched on again", async () => {
    const { joins, switches } = computer({ switches: { runner: false } });
    expect(await joins()).toBe(0);
    expect(switches().runner).toBe(true);
  });
});

describe("a computer that may not join", () => {
  const refused: Array<[string, Computer, string]> = [
    ["runs its own Cortex", { cortex: true }, "runs its own"],
    ["has its own Cortex in the service", { switches: { cortex: true } }, "service cortex off"],
    [
      "has its own Cortex that is stopped",
      { connection: connectionTo(randomUUID(), "http://127.0.0.1:4319") },
      "runs its own",
    ],
    [
      "works for another board",
      { connection: connectionTo(randomUUID(), "https://other.example.com"), boards: { [URL]: board } },
      "already works for another board, Work at https://other.example.com, and a machine serves one. End that first: " +
        "remove this machine there, in Settings › Cortex, or run `connect stop`",
    ],
    [
      "works for another board, with only the desktop app installed",
      {
        connection: connectionTo(randomUUID(), "https://other.example.com"),
        boards: { [URL]: board },
        noCommand: true,
      },
      "or choose again in the desktop app",
    ],
    [
      "works for a board that was at this address before",
      { connection: connectionTo(randomUUID()), credentialWorks: false },
      "already works for another board",
    ],
    [
      "works for this board at another address",
      { connection: connectionTo(board, TAILNET), runner: { version: "0.0.0-old", service: true } },
      "machine of this board already",
    ],
    [
      "works for another board of this server",
      { connection: connectionTo(randomUUID()), runner: { version: BRAND.version, service: true } },
      "nothing needs doing",
    ],
    [
      "works for another board of this server through the app",
      { connection: connectionTo(randomUUID()), runner: { version: "0.0.0-app", service: false } },
      "nothing needs doing",
    ],
    [
      "works for another board of this server, runs no runner and can't have the service",
      { connection: connectionTo(randomUUID()), fails: ["systemctl --user show-environment"] },
      "systemd doesn't answer",
    ],
    [
      "works for another board of this server, at another address",
      {
        connection: connectionTo(SECOND, `${TAILNET}/b/aaaaaaaa`),
        boards: { [URL]: board, [`${URL}/b/aaaaaaaa`]: SECOND },
        runner: { version: BRAND.version, service: true },
      },
      "nothing needs doing",
    ],
    [
      "has lost its connection to another board of this server",
      {
        connection: connectionTo(SECOND, `${URL}/b/aaaaaaaa`),
        boards: { [URL]: board, [`${URL}/b/aaaaaaaa`]: SECOND },
        credentialWorks: false,
      },
      "from the Add machine window of Work instead",
    ],
    [
      "works for another board through the app",
      {
        connection: connectionTo(randomUUID(), "https://other.example.com"),
        boards: { [URL]: board },
        runner: { version: BRAND.version, service: false },
      },
      "already works for another board",
    ],
    [
      "has the app's runner, which is too old to connect by itself",
      { runner: { version: "0.0.0-app", service: false, tooOld: true } },
      "too old to join by itself. Update it",
    ],
    ["runs a service whose settings can't be found", { serviceActive: true, noServiceFile: true }, "XDG_CONFIG_HOME"],
    ["has data a newer version wrote", { dataRefusal: "A newer version has run here." }, "A newer version"],
    ["has no systemd for the user", { fails: ["systemctl --user show-environment"] }, "systemd doesn't answer"],
    ["is a Mac without a desktop session", { platform: "darwin", fails: ["launchctl print gui/"] }, "desktop session"],
    ["can't reach the board", { noBoard: true }, "Nothing answers"],
  ];
  it.each(refused)("%s: says why, changes nothing and keeps the code", async (_, state, why) => {
    const { check, joins, changes, lines } = computer(state);
    expect(await check()).toBe(1);
    expect(lines.join("\n")).toContain(why);
    expect(await joins()).toBe(1);
    expect(changes).toEqual([]);
  });
});

describe("a join that goes wrong", () => {
  it("keeps the code when the service doesn't start", async () => {
    const { joins, changes, lines } = computer({ fails: ["systemctl --user enable"] });
    expect(await joins()).toBe(1);
    expect(changes).not.toContain(JOINED);
    expect(lines.at(-1)).toContain("The code wasn't used");
  });

  it("asks for a new code when this one has expired, and pasting again only joins", async () => {
    const { joins, changes, lines } = computer({ code: "expired" });
    expect(await joins()).toBe(1);
    expect(lines.at(-1)).toContain("with a new code");
    changes.length = 0;
    await joins();
    expect(changes).toEqual([JOINED]);
  });

  it("refuses arguments it doesn't know", async () => {
    const { deps, changes } = computer();
    for (const args of [
      [],
      [URL],
      ["--check"],
      [URL, CODE, "more"],
      [JOIN_ONLY_FLAG, "--check", URL],
      [JOIN_PORT_FLAG, "x", URL, CODE],
      [JOIN_PORT_FLAG, URL, CODE],
    ]) {
      expect(await runJoinHereCommand(args, deps)).toBe(2);
    }
    expect(changes).toEqual([]);
  });
});

describe.runIf(process.platform === "linux")("a stopped service, joined from a shell set up for another runner", () => {
  const [HOME, PORT, BIND] = [brandEnv("HOME"), brandEnv("PORT"), brandEnv("BIND")];

  /** Joins with this computer's own deps, but for the OS and the board; returns the service file it is left with. */
  async function rewritten(settings: (home: string) => Record<string, string>, port: string | null = null) {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-join-here-`));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, "config"));
    const others = { [HOME]: join(home, "other"), [PORT]: "4600", [BIND]: "private" };
    for (const [key, value] of Object.entries(others)) vi.stubEnv(key, value);
    const unit = systemdUnit({ command: ["/opt/x"], environment: settings(home), logFile: "/l" }, join(home, "config"));
    mkdirSync(dirname(unit.path), { recursive: true });
    writeFileSync(unit.path, unit.contents);
    const { service, dataRefusal: refusal } = defaultDeps(port);
    const faked = computer();
    const written: string[] = [];
    const deps: JoinHereDeps = {
      ...faked.deps,
      dataRefusal: refusal,
      service: {
        ...faked.deps.service,
        env: service.env,
        dataDir: service.dataDir,
        writeFile: (path, contents) => {
          if (path.endsWith(SYSTEMD_UNIT)) written.push(contents);
        },
      },
    };
    expect(await runJoinHereCommand([URL, CODE], deps)).toBe(0);
    expect(faked.changes).toEqual(["service started", JOINED]);
    return { home, dataDir: service.dataDir, unit: written.at(-1)! };
  }

  it("keeps its own folder and port", async () => {
    const { home, dataDir, unit } = await rewritten((at) => ({ [HOME]: join(at, "mine"), [PORT]: "4555" }));
    expect(dataDir).toBe(join(home, "mine"));
    expect(unit).toContain(`${HOME}=${dataDir}"`);
    expect(unit).toContain(`${PORT}=4555"`);
    expect(unit).not.toContain(BIND);
  });

  it("keeps the defaults it was left on", async () => {
    const { home, dataDir, unit } = await rewritten(() => ({}));
    expect(dataDir).toBe(join(home, `.${BRAND.id}-runner`));
    for (const key of [HOME, PORT, BIND]) expect(unit).not.toContain(`${key}=`);
  });

  it("takes the port the line itself asks for", async () => {
    expect((await rewritten(() => ({ [PORT]: "4555" }), "4700")).unit).toContain(`${PORT}=4700"`);
  });
});

describe("the runner's data", () => {
  it("is refused once a newer version has written it, and not before", () => {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-join-here-`));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    expect(dataRefusal(home, {})).toBeNull();
    const db = openDatabase(join(home, "data.sqlite"));
    db.close();
    expect(dataRefusal(home, {})).toBeNull();
    const newer = new DatabaseSync(join(home, "data.sqlite"));
    newer.prepare("INSERT INTO migrations (name, applied_at) VALUES (?, ?)").run("9999_newer.sql", "2099-01-01");
    newer.close();
    expect(dataRefusal(home, {})).toContain("A newer version");
  });
});
