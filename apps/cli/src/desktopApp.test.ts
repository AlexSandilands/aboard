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

const THEME: AppResult<"app theme"> = {
  mode: "system",
  shown: "dark",
  light: { id: "t3-code", name: "T3 Code" },
  dark: { id: "tide", name: "Tide" },
  themes: [
    { id: "t3-code", name: "T3 Code", sides: ["light", "dark"], own: false },
    { id: "tide", name: "Tide", sides: ["light", "dark"], own: false },
    { id: "mine", name: "Mine", sides: ["dark"], own: true },
  ],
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

  it("goes to another app than the installed one when told where", async () => {
    const { type, asked } = await withApp(says("app release-notes", { on: false }), "sandbox");
    expect((await type("app", "release-notes", "off")).out).toContain("doesn't show");
    expect(asked).toEqual([{ command: "app release-notes", args: { show: "off" } }]);
  });

  it("gives the app's reason when it refuses", async () => {
    const { type } = await withApp({ ok: false, code: "NOT_FOUND", error: "The app has no board called x." });
    expect(await type("app", "show", "x")).toMatchObject({ exit: 1, out: "", said: "The app has no board called x." });
  });

  it("says so when the app doesn't run, which for its status is an answer", async () => {
    const { type } = testCli();
    expect(await type("app", "tray", "white")).toMatchObject({ exit: 1, said: expect.stringContaining("app open") });
    const status = await type("app", "status", "--json");
    expect(status.exit).toBe(0);
    expect(JSON.parse(status.out)).toEqual({ running: false });
  });

  it("says that the versions differ when it can't read the answer", async () => {
    for (const answer of ["not json\n", JSON.stringify({ ok: true, data: { icon: 4 } })]) {
      const { type } = await withApp(answer);
      expect(await type("app", "tray")).toMatchObject({ exit: 1, said: expect.stringContaining("wasn't understood") });
    }
    expect(await (await withApp("")).type("app", "tray")).toMatchObject({ exit: 1 });
  });

  it("lets nothing from the app move the terminal's cursor", async () => {
    const board = { id: "work0001", name: "\u001b[2JGone", shown: true };
    const { type } = await withApp({ ok: true, data: { board } });
    expect((await type("app", "show", "work0001")).out).toBe("The app shows  [2JGone.");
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

  it("shows the app at a glance", async () => {
    // A Mac has its own words, below. Windows stays itself, as its app is reached another way.
    const { type } = await withApp(running, undefined, windows ? "win32" : "linux");
    expect((await type("app", "status")).out).toBe(
      [
        `${BRAND.name} v1.0.0 runs, in the tray.`,
        "",
        "Server         https://board.example.com",
        "Board          Home",
        "Tray icon      white",
        "Release notes  shown after an update",
        "Insiders       off",
        "Updates        v1.0.0 is the newest",
        "",
        "Boards",
        "* Home",
        "  My work",
      ].join("\n"),
    );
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

describe("app theme", () => {
  it("lists the themes when none is named", async () => {
    const { type, asked } = await withApp(says("app theme", THEME));
    expect((await type("app", "theme")).out).toBe(
      [
        "The app uses T3 Code when light, Tide when dark, and is dark, as the system is.",
        "",
        "Themes",
        "* T3 Code  t3-code",
        "* Tide     tide",
        "  Mine     mine     your own, dark only",
      ].join("\n"),
    );
    expect(asked).toEqual([{ command: "app theme", args: {} }]);
  });

  it("takes one of light, dark and system, and asks nothing for two", async () => {
    const tide = { id: "tide", name: "Tide" };
    const { type, asked } = await withApp(says("app theme", { ...THEME, mode: "dark", light: tide, dark: tide }));
    expect((await type("app", "theme", "Tide", "--dark")).out).toBe("The app uses Tide, and is always dark.");
    expect(asked).toEqual([{ command: "app theme", args: { name: "Tide", dark: true } }]);
    expect(await type("app", "theme", "--dark", "--light")).toMatchObject({ exit: 2 });
    expect(asked).toHaveLength(1);
  });
});

describe("app look", () => {
  const LOOK: AppResult<"app look"> = {
    settings: [
      { key: "contrast", name: "Contrast", value: 110, standard: 100, takes: "50 to 200" },
      { key: "smoothMotion", name: "Smooth motion", value: true, standard: true, takes: "on or off" },
    ],
    card: [
      { id: "title", name: "Title", on: true, always: true },
      { id: "labels", name: "Labels", on: false, always: false },
    ],
  };

  it("lists every setting with its flag, or only what was set", async () => {
    const { type, asked } = await withApp(says("app look", LOOK));
    const all = (await type("app", "look")).out;
    expect(all).toContain("--contrast       110  100       50 to 200");
    expect(all).toContain("--smooth-motion  on   on        on or off");
    expect(all).toContain("* title             Title (always)\n  labels            Labels");
    expect((await type("app", "look", "--contrast", "110")).out).toBe("Contrast  110");
    expect((await type("app", "look", "--card-hide", "Labels", "--card-show", "title")).out).toBe(
      "Title   on the card\nLabels  off the card",
    );
    expect(asked.slice(1).map((a) => a.args)).toEqual([
      { contrast: 110 },
      { cardHide: ["Labels"], cardShow: ["title"] },
    ]);
  });
});

describe("app update", () => {
  it("says that the app asks, and installs nothing itself", async () => {
    const update = { ...UPDATE, status: "ready" as const, version: "1.1.0" };
    const { type } = await withApp(says("app update", { update, asks: true }));
    expect((await type("app", "update")).out).toBe("v1.1.0 is ready. The app's window asks whether to install it now.");
  });

  it("says what a look for one found", async () => {
    const found = async (update: Partial<DesktopUpdateState>, ...flags: string[]) =>
      (
        await (
          await withApp(says("app update", { update: { ...UPDATE, ...update }, asks: false }))
        ).type("app", "update", ...flags)
      ).out;
    expect(await found({})).toBe("Updates: v1.0.0 is the newest.");
    expect(await found({ status: "downloading", version: "1.1.0", percent: 4 })).toMatch(
      /^Updates: downloading v1.1.0, 4%\. Run/,
    );
    expect(await found({ status: "available", version: "1.1.0", noticeVia: "pacman" })).toContain("pacman -Syu");
    expect(await found({ status: "error", error: "No network." })).toBe("Updates: couldn't look: No network.");
    expect(await found({}, "--auto", "off")).toContain("no longer");
  });
});
