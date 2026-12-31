import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_REQUEST_MAX, appPlaceIn, type AppAnswer, type AppRequest } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openControlSocket, type ControlSocket, type ControlSocketOptions } from "./controlSocket.ts";

const windows = process.platform === "win32";
let root: string;
let opened: ControlSocket[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "app-"));
  opened = [];
});
afterEach(async () => {
  await Promise.all(opened.map((s) => s.close()));
  rmSync(root, { recursive: true, force: true });
});

const placeNow = () => appPlaceIn(join(root, "app").replaceAll("\\", "/"));

async function start(over: Partial<ControlSocketOptions> = {}) {
  const asked: AppRequest[] = [];
  const place = placeNow();
  const control = await openControlSocket({
    place,
    answer: async (request) => {
      asked.push(request);
      return { ok: true, data: { did: request.command } };
    },
    ...over,
  });
  opened.push(control);
  return { asked, place, control, path: windows ? readFileSync(place.pipeFile, "utf8") : place.socket };
}

/** Sends the text as it is, and gives what came back before the connection closed. */
const say = (path: string, text: string): Promise<string> =>
  new Promise((resolve, reject) => {
    let back = "";
    const socket = connect(path, () => void socket.write(text));
    socket.setEncoding("utf8").on("data", (part: string) => (back += part));
    socket.on("error", reject);
    socket.on("close", () => resolve(back));
  });
const ask = async (path: string, value: unknown): Promise<AppAnswer> =>
  JSON.parse(await say(path, `${JSON.stringify(value)}\n`)) as AppAnswer;

describe("the app's way in", () => {
  it("answers one of its commands, and closes", async () => {
    const { path, asked } = await start();
    const request = { command: "app tray", args: { icon: "white" } };
    expect(await ask(path, request)).toEqual({ ok: true, data: { did: "app tray" } });
    expect(asked).toEqual([request]);
  });

  it("refuses everything else, and does nothing", async () => {
    const { path, asked } = await start();
    expect(await ask(path, { command: "boards delete", args: { board: "Home" } })).toMatchObject({ code: "UNKNOWN" });
    expect(await ask(path, { command: "app status", args: { token: true } })).toMatchObject({ code: "INVALID" });
    // As a web page would, if it could reach it.
    expect(JSON.parse(await say(path, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"))).toMatchObject({ ok: false });
    expect(JSON.parse(await say(path, "x".repeat(APP_REQUEST_MAX + 10)))).toMatchObject({ ok: false });
    expect(asked).toEqual([]);
  });

  it("answers only the first line, and lets go of a caller that says nothing", async () => {
    const { path, asked } = await start({ requestMs: 50 });
    const line = JSON.stringify({ command: "app status", args: {} });
    expect((await say(path, `${line}\n${line}\n`)).trim().split("\n")).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(await say(path, line)).toBe("");
  });

  it("says why when a command fails", async () => {
    const { path } = await start({ answer: () => Promise.reject(new Error("no window")) });
    expect(await ask(path, { command: "app status", args: {} })).toEqual({
      ok: false,
      code: "FAILED",
      error: "no window",
    });
  });

  it("takes its socket away when it closes, and can open again", async () => {
    const { control, place } = await start();
    await control.close();
    expect(existsSync(windows ? place.pipeFile : place.socket)).toBe(false);
    const { path } = await start();
    expect(await ask(path, { command: "app status", args: {} })).toMatchObject({ ok: true });
  });

  it.runIf(windows)("has another pipe at each start", async () => {
    const first = await start();
    await first.control.close();
    expect((await start()).path).not.toBe(first.path);
  });
});

describe.skipIf(windows)("the socket's folder", () => {
  it("is closed to other users, also when it was open before", async () => {
    mkdirSync(join(root, "app"));
    chmodSync(join(root, "app"), 0o755);
    const { place } = await start();
    expect(statSync(place.dir).mode & 0o777).toBe(0o700);
    expect(statSync(place.socket).mode & 0o777).toBe(0o600);
  });

  it("isn't a link to somewhere else", async () => {
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(root, "app"));
    await expect(start()).rejects.toThrow("isn't a folder");
  });

  it("replaces the socket of an app that crashed", async () => {
    mkdirSync(join(root, "app"));
    // A process that ends without closing leaves its socket behind.
    const left = placeNow().socket;
    spawnSync(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(left)}, () => process.kill(process.pid, "SIGKILL"))`,
    ]);
    expect(existsSync(left)).toBe(true);
    const { path } = await start();
    expect(await ask(path, { command: "app status", args: {} })).toMatchObject({ ok: true });
  });

  it("leaves the socket of one that runs, and a file that isn't a socket", async () => {
    const { path } = await start();
    await expect(start()).rejects.toThrow("another app answers");
    expect(await ask(path, { command: "app status", args: {} })).toMatchObject({ ok: true });

    await opened.pop()!.close();
    writeFileSync(placeNow().socket, "mine");
    await expect(start()).rejects.toThrow("isn't a socket");
    expect(readFileSync(placeNow().socket, "utf8")).toBe("mine");
  });
});
