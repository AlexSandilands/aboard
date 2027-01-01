import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import {
  APP_HOME_ENV,
  APP_RESULTS,
  AppRequest,
  BRAND,
  appHome,
  appPlaceIn,
  type AppAnswer,
  type AppRequestName,
  type AppResult,
  type DesktopUpdateState,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { removeHomes, testCli } from "./testCli.ts";

// The command line against an app that answers what a test says. The app's own half is tested in apps/desktop.

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  removeHomes();
});

const UPDATE: DesktopUpdateState = {
  mode: "self-update",
  disabledReason: null,
  currentVersion: "1.0.0",
  autoCheck: true,
  status: "up-to-date",
  version: null,
  percent: null,
  checkedAt: 1,
  error: null,
  noticeVia: null,
  insiders: false,
  insidersFrom: "setting",
};

const windows = process.platform === "win32";

/** An app that answers every request the same, and what it was asked. */
async function withApp(answer: AppAnswer | string, dir?: string, platform = process.platform) {
  const t = testCli({ platform });
  const place = appPlaceIn(dir ? `${t.home}/${dir}` : appHome(t.home));
  if (dir) t.cli.env[APP_HOME_ENV] = place.dir;
  mkdirSync(place.dir, { recursive: true });
  const address = windows ? `\\\\.\\pipe\\${randomUUID()}` : place.socket;
  if (windows) writeFileSync(place.pipeFile, address);
  const asked: AppRequest[] = [];
  const server = createServer((socket) => {
    socket.setEncoding("utf8").once("data", (line: string) => {
      asked.push(AppRequest.parse(JSON.parse(line)));
      socket.end(typeof answer === "string" ? answer : `${JSON.stringify(answer)}\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(address, done));
  return { ...t, asked };
}
const says = <N extends AppRequestName>(command: N, data: AppResult<N>): AppAnswer => ({
  ok: true,
  data: APP_RESULTS[command].parse(data),
});

describe("the desktop app's commands", () => {
  it("asks the app, and prints its answer as text or as data", async () => {
    const board = { id: "work0001", name: "My work", shown: true };
    const { type, asked } = await withApp(says("app show", { board }));
    expect(await type("app", "show", "my work")).toMatchObject({ exit: 0, out: "The app shows My work.", said: "" });
    expect(asked).toEqual([{ command: "app show", args: { board: "my work" } }]);
    expect(JSON.parse((await type("app", "show", "my work", "--json")).out)).toEqual({ board });
  });
});

describe("app status", () => {
  const running = says("app status", {
    version: "1.0.0",
    server: "https://board.example.com",
    boards: [
      { id: "home0001", name: "Home", shown: true },
      { id: "work0001", name: "My work", shown: false },
    ],
    notShown: null,
    windowOpen: false,
    trayIcon: "white",
    releaseNotes: true,
    update: UPDATE,
  });

  // A Mac's app listens on a socket file, which a test on Windows can't.
  it.skipIf(windows)("calls the tray the menu bar on a Mac", async () => {
    const { type } = await withApp(running, undefined, "darwin");
    const { out } = await type("app", "status");
    expect(out).toContain(`${BRAND.name} v1.0.0 runs, in the menu bar.`);
    expect(out).toMatch(/^Menu bar icon +white$/m);
    expect(out).not.toMatch(/tray/i);
  });
});

describe("app update", () => {
  it("says that the app asks, and installs nothing itself", async () => {
    const update = { ...UPDATE, status: "ready" as const, version: "1.1.0" };
    const { type } = await withApp(says("app update", { update, asks: true }));
    expect((await type("app", "update")).out).toBe("v1.1.0 is ready. The app's window asks whether to install it now.");
  });
});
