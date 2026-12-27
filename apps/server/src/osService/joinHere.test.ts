import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, JOIN_ONLY_EXIT_CODE, ServiceSwitches } from "@repo/contracts";
import { describe, expect, it, onTestFinished } from "vitest";
import { openDatabase } from "../db/database.ts";
import type { StoredConnection } from "../fleet/runner/connectionFile.ts";
import { JoinError } from "../fleet/runner/join.ts";
import type { ServiceDeps } from "./cli.ts";
import { dataRefusal, runJoinHereCommand, type JoinHereDeps } from "./joinHere.ts";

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
  runner?: { version: string; service: boolean } | null;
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
  /** Only the desktop app is installed. */
  noCommand?: boolean;
}

/** A computer in some state: records what changed it, in order. */
function computer(state: Computer = {}) {
  let runner = state.runner ?? null;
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
        runner = { version: BRAND.version, service: true };
      }
      if (line.includes("is-active")) return { status: 0, stdout: runner?.service ? "active" : "inactive", stderr: "" };
      // The agent itself, not the user's desktop session.
      if (/launchctl print .*\//.test(line) && line.includes(`${BRAND.id}.runner`)) {
        return { status: runner?.service ? 0 : 113, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "yes", stderr: "" };
    },
    writeFile: (path, contents) => void files.set(path, contents),
    mkdir: () => {},
    removeFile: (path) => void files.delete(path),
    exists: (path) => files.has(path),
    readFile: (path) => files.get(path) ?? null,
    runnerUrl: async () => (runner ? RUNNER : null),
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
    runnerVersion: async () => runner?.version ?? null,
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

  it("only joins where this version's service runs already, and starts an older one again on it", async () => {
    const same = computer({ runner: { version: BRAND.version, service: true } });
    expect(await same.check()).toBe(0);
    expect(await same.joins()).toBe(0);
    expect(same.changes).toEqual([JOINED]);
    const older = computer({ runner: { version: "0.0.0-old", service: true } });
    expect(await older.joins()).toBe(0);
    expect(older.changes).toEqual(["service started", JOINED]);
  });

  it("joins with a runner that isn't the service's, and installs nothing beside it", async () => {
    // The desktop app's, of a version of its own.
    const app = computer({ runner: { version: "0.0.0-app", service: false }, fails: ["systemctl --user show"] });
    expect(await app.check()).toBe(JOIN_ONLY_EXIT_CODE);
    expect(await app.joins()).toBe(0);
    expect(app.changes).toEqual([JOINED]);
    expect(app.lines.join("\n")).toContain("no background service is installed");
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
    for (const args of [[], [URL], ["--check"], [URL, CODE, "more"]]) {
      expect(await runJoinHereCommand(args, deps)).toBe(2);
    }
    expect(changes).toEqual([]);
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
