import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BRAND,
  BRAND_REPOSITORY,
  CORTEX_UPDATE_PATH,
  type CortexUpdate,
  releaseNotesUrl,
  SERVER_CHECKSUMS,
  SERVER_LAUNCHER_NAME,
  ServiceSwitches,
  brandEnv,
  serverReleaseName,
  type NotificationList,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardDatabase, boardsOnDisk } from "../boards/onDisk.ts";
import { takeDataFolder } from "../dataFolder.ts";
import { releaseInstall } from "../releaseInstall.ts";
import { startServer, type RunningServer } from "../server.ts";
import { withoutProcesses } from "../test/harness.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { localCortexConfig, serverConfig } from "../test/serverConfig.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { COPY_FOLDER } from "../updates/copy.ts";
import { createServiceUpdate } from "../updates/service.ts";
import { createSupervisor, type Supervisor } from "./supervisor.ts";
import { writeSwitches } from "./switches.ts";

// Cortex updating itself in its service (ADR 0057), with real servers on a throwaway install: both "versions" are this
// code, told apart by the version each is given. What a power cut leaves is in updates/service.test.ts.

const OLD = "1.0.0";
const NEW = "1.1.0";
const nameOf = (version: string) => serverReleaseName(version, "linux-x64");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** This computer's Cortex on `OLD` in its service, which may ask for new versions and hears of `NEW`. */
function installed() {
  const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-install-`));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const version of [OLD, NEW]) {
    const bin = join(root, "releases", nameOf(version), "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, SERVER_LAUNCHER_NAME), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  }
  symlinkSync(join("releases", nameOf(OLD)), join(root, "current"));
  const env = { [brandEnv("LAUNCHER")]: join(root, "current/bin", SERVER_LAUNCHER_NAME), [brandEnv("SERVICE")]: "1" };
  const install = releaseInstall({ env, platform: "linux", arch: "x64", log: { warn() {} } })!;

  const runner = serverConfig({ role: "runner" });
  const cortex = localCortexConfig({ startedBy: "service", pollers: true }, { runnerHome: runner.homeDir });
  cleanups.push(() => {
    for (const { homeDir } of [runner, cortex]) rmSync(homeDir, { recursive: true, force: true });
  });
  writeSwitches(runner.homeDir, ServiceSwitches.parse({ cortex: true }));
  const release = {
    tag_name: `v${NEW}`,
    published_at: "2026-11-01T10:00:00Z",
    html_url: releaseNotesUrl(BRAND_REPOSITORY!, NEW),
    assets: [{ name: SERVER_CHECKSUMS }],
  };
  const lines: string[] = [];

  /** The service's process, on whatever `current` points at. `restarted` resolves when it asks to be started again. */
  function boot() {
    const version = basename(readlinkSync(join(root, "current"))) === nameOf(NEW) ? NEW : OLD;
    let restart = () => {};
    const restarted = new Promise<void>((resolve) => (restart = resolve));
    const log = { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) };
    const homes = () => ({ cortex: cortex.homeDir, runner: runner.homeDir });
    const supervisor = createSupervisor({
      runner,
      cortex: () => cortex,
      update: createServiceUpdate({ install, homes, version, log }),
      start: (given, parts) =>
        startServer(
          given,
          withoutProcesses({
            appVersion: version,
            updateFetch: () => Promise.resolve(Response.json([release])),
            log: { info() {}, warn() {} },
          }),
          parts,
        ),
      onRestart: restart,
      checkMs: 20,
      retryMs: 50,
      trialRetryMs: 10,
      log,
    });
    cleanups.push(() => supervisor.close());
    return { version, supervisor, restarted };
  }
  const current = () => basename(readlinkSync(join(root, "current")));
  return { root, install, runner, cortex, lines, boot, current };
}

/** The first answer that is one, however long a busy machine takes. */
const waitFor = <T>(read: () => T | null | undefined | false | Promise<T | null | undefined | false>): Promise<T> =>
  vi.waitFor(
    async () => {
      const value = await read();
      if (!value) throw new Error("not yet");
      return value;
    },
    { timeout: 30_000, interval: 50 },
  );

const api = async <T>(server: RunningServer, path: string, method = "GET", body?: unknown): Promise<T> => {
  const res = await ownFetch(`${server.url}${path}`, {
    method,
    headers: { origin: server.url, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
};
const read = (server: RunningServer) => api<CortexUpdate>(server, CORTEX_UPDATE_PATH);
/** The page offers it once GitHub was asked, which switching the check on does at once. */
const offered = async (server: RunningServer) => {
  for (const checkForUpdates of [false, true]) await api(server, "/api/settings", "PATCH", { checkForUpdates });
  return read(server);
};
const press = (server: RunningServer) => api<CortexUpdate>(server, CORTEX_UPDATE_PATH, "POST", { version: NEW });
const up = async (supervisor: Supervisor) => {
  await supervisor.start();
  return waitFor(() => supervisor.cortex());
};

describe.skipIf(process.platform === "win32")("Update now", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("restarts Cortex on the new version, with every board and its runner", async () => {
    const s = installed();
    const first = s.boot();
    const cortex = await up(first.supervisor);
    await api(cortex, "/api/boards", "POST", { name: "Work", color: 200 });
    expect(await offered(cortex)).toMatchObject({ version: OLD, updatesItself: true, release: { version: NEW } });
    expect(await press(cortex)).toMatchObject({ progress: { version: NEW } });
    await first.restarted;
    expect(first.supervisor.cortex()).toBeNull();
    expect(s.current()).toBe(nameOf(NEW));
    await first.supervisor.close();

    const second = s.boot();
    expect(second.version).toBe(NEW);
    const now = await up(second.supervisor);
    expect(await read(now)).toMatchObject({
      version: NEW,
      release: null,
      progress: null,
      outcome: { result: "done", from: OLD, to: NEW },
    });
    expect((await api<{ boards: unknown[] }>(now, "/api/boards")).boards).toHaveLength(2);
    await waitFor(() => now.localRunner?.status().state === "running");
    expect(existsSync(join(s.root, "update", "mark.json"))).toBe(false);
  });

  it("comes back by itself when a board doesn't open in the new version, and tells the owner why", async () => {
    const s = installed();
    const first = s.boot();
    const cortex = await up(first.supervisor);
    await api(cortex, "/api/boards", "POST", { name: "Work", color: 200 });
    await offered(cortex);
    await press(cortex);
    await first.restarted;
    await first.supervisor.close();

    // As a migration that breaks one board would leave it.
    const work = boardsOnDisk(s.cortex.homeDir)!.find((board) => !board.first)!;
    const db = new DatabaseSync(boardDatabase(s.cortex.homeDir, work));
    db.exec("PRAGMA foreign_keys = OFF; DROP TABLE tasks");
    db.close();
    const second = s.boot();
    await second.supervisor.start();
    await second.restarted;
    expect(second.supervisor.cortex()).toBeNull();
    expect(s.lines.filter((line) => line.includes("didn't start"))).toHaveLength(1);
    expect(s.current()).toBe(nameOf(OLD));
    await second.supervisor.close();

    const third = s.boot();
    expect(third.version).toBe(OLD);
    const back = await up(third.supervisor);
    const { outcome, version } = await read(back);
    expect(version).toBe(OLD);
    expect(outcome).toMatchObject({ result: "failed", cameBack: true });
    expect(outcome!.why).toContain('the board "Work" doesn\'t open');
    const { boards } = await api<{ boards: Array<{ error: string | null }> }>(back, "/api/boards");
    expect(boards.map((board) => board.error)).toEqual([null, null]);
    const told = await api<NotificationList>(back, "/api/notifications");
    expect(told.items.map((n) => [n.kind, n.title])).toEqual([["cortex_update", `Cortex is still on ${OLD}`]]);
    // Told once, not at every start.
    await third.supervisor.close();
    const fourth = await up(s.boot().supervisor);
    expect((await api<NotificationList>(fourth, "/api/notifications")).items).toHaveLength(1);
  });

  it("comes back when no board opens in it", async () => {
    const s = installed();
    const first = s.boot();
    const cortex = await up(first.supervisor);
    await offered(cortex);
    await press(cortex);
    await first.restarted;
    await first.supervisor.close();
    const [main] = boardsOnDisk(s.cortex.homeDir)!;
    const db = new DatabaseSync(boardDatabase(s.cortex.homeDir, main!));
    db.exec("PRAGMA foreign_keys = OFF; DROP TABLE tasks");
    db.close();
    const second = s.boot();
    await second.supervisor.start();
    // Nothing of a server that couldn't open is left to run on its closed databases, which would end the process.
    await second.restarted;
    await second.supervisor.close();
    const back = await up(s.boot().supervisor);
    expect((await read(back)).outcome).toMatchObject({ result: "failed", cameBack: true });
  });

  it("leaves nothing listening of a new version that fails once it listens, and says what was wrong", async () => {
    const s = installed();
    const first = s.boot();
    const cortex = await up(first.supervisor);
    const { url } = cortex;
    await offered(cortex);
    await press(cortex);
    await first.restarted;
    await first.supervisor.close();
    // The same port each time, as a real one has: a try that is left running would be in the next one's way.
    s.cortex.port = Number(new URL(url).port);
    const inTheWay = join(s.cortex.homeDir, "server.json");
    mkdirSync(inTheWay);
    const second = s.boot();
    await second.supervisor.start();
    await second.restarted;
    await expect(ownFetch(`${url}/api/health`)).rejects.toThrow("ECONNREFUSED");
    await second.supervisor.close();
    rmSync(inTheWay, { recursive: true });
    const back = await up(s.boot().supervisor);
    const { outcome } = await read(back);
    expect(outcome).toMatchObject({ result: "failed", cameBack: true });
    expect(outcome!.why).toContain("EISDIR");
  });

  it("goes on with this version when it can't switch to the new one", async () => {
    const s = installed();
    const { supervisor } = s.boot();
    const cortex = await up(supervisor);
    await offered(cortex);
    const pointAt = s.install.pointAt;
    s.install.pointAt = (release) => {
      if (release === nameOf(NEW)) throw new Error("the disk is full");
      pointAt(release);
    };
    await press(cortex);
    const again = await waitFor(() => (supervisor.cortex() === cortex ? null : supervisor.cortex()));
    expect((await read(again)).outcome).toMatchObject({ result: "failed", why: "the disk is full", cameBack: false });
    expect(s.current()).toBe(nameOf(OLD));
  });

  it("waits for this computer's runs, can be cancelled, and then starts work again", async () => {
    const s = installed();
    const { supervisor } = s.boot();
    const cortex = await up(supervisor);
    await offered(cortex);
    const runner = await waitFor(() => cortex.localRunner?.server() ?? null);
    let runs = 1;
    runner.ctx.integrations.runnerHost.machineWorkInFlight = () => runs;
    const held = () => cortex.ctx.integrations.fleet.list().machines.some((machine) => machine.heldForUpdate);
    // Connected, as that sends it the same things as a cancelled update does.
    await waitFor(() => cortex.ctx.integrations.fleet.list().machines[0]?.connection === "connected");
    await press(cortex);
    await waitFor(async () => (await read(cortex)).progress?.state === "waiting");
    expect((await read(cortex)).progress?.waitingFor).toEqual(["1 other short job"]);
    expect(held()).toBe(true);
    const machineId = cortex.ctx.services.fleet.list()[0]!.id;
    const { skillSyncs, boardAccess } = cortex.ctx.integrations;
    await expect(skillSyncs.sync(machineId)).rejects.toThrow("starts nothing new until");
    // Let through just before the hold, and still on its way: the runner knows of nothing.
    runs = 0;
    const onItsWay = vi.spyOn(cortex.ctx.integrations.remoteWork, "tasklessNow").mockReturnValue(2);
    expect((await read(cortex)).progress?.waitingFor).toEqual(["2 other short jobs"]);
    runs = 1;
    onItsWay.mockRestore();
    const resumed = [vi.spyOn(skillSyncs, "connected"), vi.spyOn(boardAccess, "connected")];
    await api(cortex, CORTEX_UPDATE_PATH, "DELETE");
    expect(held()).toBe(false);
    for (const sent of resumed) expect(sent).toHaveBeenCalledExactlyOnceWith(machineId);
    expect(await read(cortex)).toMatchObject({ progress: null, outcome: null });
    runs = 0;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(supervisor.cortex()).toBe(cortex);
  });

  it("leaves the data alone when the desktop app's Cortex has taken it up meanwhile", async () => {
    const s = installed();
    const first = s.boot();
    const cortex = await up(first.supervisor);
    await offered(cortex);
    await press(cortex);
    await first.restarted;
    await first.supervisor.close();

    const app = await startServer(s.cortex, withoutProcesses());
    cleanups.push(() => app.close());
    const second = s.boot();
    await second.supervisor.start();
    expect(existsSync(join(s.root, "update", "mark.json"))).toBe(false);
    expect(s.lines.join("\n")).toContain("another server has used the data");
    await app.close();
    await waitFor(() => second.supervisor.cortex());
  });

  it("begins no update while another process runs this computer's runner, whose data it would copy", async () => {
    const s = installed();
    // Its own, before the service had one inside its Cortex.
    const own = await startServer(s.runner, withoutProcesses());
    cleanups.push(() => own.close());
    const { supervisor } = s.boot();
    const cortex = await up(supervisor);
    await offered(cortex);
    await press(cortex);
    const outcome = await waitFor(async () => (await read(cortex)).outcome);
    expect(outcome).toMatchObject({ result: "failed", cameBack: false });
    expect(outcome.why).toContain(`another runner runs at ${own.url}`);
    expect(supervisor.cortex()).toBe(cortex);
    expect(s.current()).toBe(nameOf(OLD));
    expect(existsSync(join(s.root, "update", "mark.json"))).toBe(false);
  });

  it("begins no update while a runner that doesn't answer has this computer's runner folder", async () => {
    const s = installed();
    const letGo = takeDataFolder(s.runner.homeDir);
    cleanups.push(letGo);
    const { supervisor } = s.boot();
    const cortex = await up(supervisor);
    await waitFor(() => cortex.localRunner?.status().state === "failed");
    await offered(cortex);
    await press(cortex);
    const outcome = await waitFor(async () => (await read(cortex)).outcome);
    expect(outcome).toMatchObject({ result: "failed", cameBack: false });
    expect(outcome.why).toContain("another runner runs on this computer's runner folder");
    expect(supervisor.cortex()).toBe(cortex);
  });

  /** An update that didn't work, up to where the old version is about to come back. */
  const aboutToGoBack = async () => {
    const s = installed();
    const first = s.boot();
    const cortex = await up(first.supervisor);
    await waitFor(() => cortex.localRunner?.status().state === "running");
    await offered(cortex);
    await press(cortex);
    await first.restarted;
    await first.supervisor.close();
    s.install.pointAt(nameOf(OLD));
    const settings = () => {
      const db = new DatabaseSync(join(s.runner.homeDir, "data.sqlite"), { readOnly: true });
      try {
        return JSON.stringify(db.prepare("SELECT * FROM settings").all());
      } finally {
        db.close();
      }
    };
    /** What a runner somebody starts by hand writes there. */
    const write = (own: RunningServer) => own.ctx.services.settings.update({ machineName: "written meanwhile" });
    /** What there is once Cortex is back. */
    const after = async (supervisor: Supervisor) => {
      const { outcome } = await read(await waitFor(() => supervisor.cortex()));
      return {
        ...outcome,
        runnerKept: settings().includes("written meanwhile"),
        copies: [s.cortex, s.runner].map(({ homeDir }) => existsSync(join(homeDir, COPY_FOLDER, "data.sqlite"))),
      };
    };
    const withoutRunner = {
      result: "failed",
      cameBack: true,
      why: expect.stringContaining(`Another runner has used ${s.runner.homeDir} since`),
      runnerKept: true,
      copies: [false, true],
    };
    return { ...s, write, after, withoutRunner };
  };

  it("goes back without the data of a runner that runs there, also when it is too busy to answer", async () => {
    for (const answers of [true, false]) {
      const s = await aboutToGoBack();
      const own = await startServer(s.runner, withoutProcesses());
      cleanups.push(() => own.close());
      s.write(own);
      // As it looks to a health request that isn't answered in time.
      if (!answers) rmSync(join(s.runner.homeDir, "server.json"));
      const { supervisor } = s.boot();
      await supervisor.start();
      expect(await s.after(supervisor)).toMatchObject(s.withoutRunner);
      await supervisor.close();
      await own.close();
    }
  });

  it("goes back without the data of a runner that ran there during the trial and has stopped", async () => {
    const s = await aboutToGoBack();
    const own = await startServer(s.runner, withoutProcesses());
    s.write(own);
    await own.close();
    const { supervisor } = s.boot();
    await supervisor.start();
    expect(await s.after(supervisor)).toMatchObject(s.withoutRunner);
  });

  it("tries again in the same process when the runner's folder can't be opened, and then goes back whole", async () => {
    const s = await aboutToGoBack();
    const lock = join(s.runner.homeDir, "in-use.lock");
    rmSync(lock);
    mkdirSync(lock);
    const { supervisor } = s.boot();
    await supervisor.start();
    await waitFor(() => s.lines.some((line) => line.includes("can't start until its update is undone")));
    // More than one try, each as able to go back as the first.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(supervisor.cortex()).toBeNull();
    expect(existsSync(join(s.root, "update", "mark.json"))).toBe(true);
    rmSync(lock, { recursive: true });
    expect(await s.after(supervisor)).toMatchObject({ result: "failed", cameBack: true, copies: [false, false] });
  });

  it("puts nothing back of a Cortex the desktop app ran meanwhile and has closed", async () => {
    const s = await aboutToGoBack();
    const app = await startServer(s.cortex, withoutProcesses());
    await api(app, "/api/boards", "POST", { name: "Made meanwhile", color: 200 });
    await app.close();
    const { supervisor } = s.boot();
    await supervisor.start();
    const cortex = await waitFor(() => supervisor.cortex());
    expect((await api<{ boards: unknown[] }>(cortex, "/api/boards")).boards).toHaveLength(2);
    expect(existsSync(join(s.cortex.homeDir, COPY_FOLDER, "data.sqlite"))).toBe(true);
  });

  it("takes no call in a new version that can't put the way back out of use, and goes back from it", async () => {
    const s = installed();
    const first = s.boot();
    const cortex = await up(first.supervisor);
    const { url } = cortex;
    await offered(cortex);
    await press(cortex);
    await first.restarted;
    await first.supervisor.close();
    s.cortex.port = Number(new URL(url).port);
    // The trial's file can't be removed. A change taken now would be lost at a later start.
    const folder = join(s.root, "update");
    chmodSync(folder, 0o500);
    cleanups.push(() => chmodSync(folder, 0o700));
    const second = s.boot();
    await second.supervisor.start();
    await second.restarted;
    expect(second.supervisor.cortex()).toBeNull();
    await expect(ownFetch(`${url}/api/health`)).rejects.toThrow("ECONNREFUSED");
    await second.supervisor.close();
    chmodSync(folder, 0o700);
    expect(s.current()).toBe(nameOf(OLD));
    const back = await up(s.boot().supervisor);
    expect((await read(back)).outcome).toMatchObject({ result: "failed", cameBack: true });
  });

  it("answers nothing but that it is starting until the service has agreed", async () => {
    const s = installed();
    let agree = () => {};
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    const agreed = new Promise<void>((resolve) => (agree = resolve));
    const starting = startServer(s.cortex, withoutProcesses(), {
      runner: () => null,
      started: () => (asked(), agreed),
    });
    await waiting;
    const { url } = JSON.parse(readFileSync(join(s.cortex.homeDir, "server.json"), "utf8")) as { url: string };
    const boards = () => ownFetch(`${url}/api/boards`);
    expect((await boards()).status).toBe(503);
    agree();
    const server = await starting;
    cleanups.push(() => server.close());
    expect((await boards()).status).toBe(200);
  });

  it("refuses a version that isn't offered", async () => {
    const s = installed();
    const cortex = await up(s.boot().supervisor);
    await expect(press(cortex)).rejects.toThrow("409");
    await offered(cortex);
    await expect(api(cortex, CORTEX_UPDATE_PATH, "POST", { version: "9.9.9" })).rejects.toThrow("isn't offered");
  });
});
