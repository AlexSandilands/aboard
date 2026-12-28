// The built app with no display, for the checks beside this (quit-check.ts, start-timing.ts). Linux only.
import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brandEnv } from "@repo/contracts";

const root = fileURLToPath(new URL("../", import.meta.url));

/** What the app prints as its server exits, before the code. */
export const SERVER_EXIT = "headless: the server exited with code ";

/** Beside `main.mjs`, which finds the preload, the icons and the server from its own folder. */
export const headlessMain = join(root, "dist/headless.mjs");

/**
 * The built main process, saying its server's exit code, and without the two things of Electron's that hang with no
 * display, as GTK draws them: the tray icon and the window's own buttons.
 */
export function writeHeadlessMain(): void {
  const electron = `
    import { BrowserWindow as Window, utilityProcess as processes } from "electron";
    export * from "electron";
    export const utilityProcess = {
      fork(...args) {
        const child = processes.fork(...args);
        // Said here: the app has often quit before the server's log has its last line.
        child.once("exit", (code) => console.log("${SERVER_EXIT}" + code));
        return child;
      },
    };
    export class Tray {
      constructor() {
        return new Proxy(this, { get: () => () => {} });
      }
    }
    export const BrowserWindow = new Proxy(Window, {
      construct(target, [{ titleBarOverlay, ...options }]) {
        const window = new target(options);
        window.setTitleBarOverlay = () => {};
        return window;
      },
    });`;
  writeFileSync(join(root, "dist/headless-electron.mjs"), electron);
  const main = readFileSync(join(root, "dist/main.mjs"), "utf8");
  writeFileSync(headlessMain, main.replaceAll(/from ?"electron"/g, 'from "./headless-electron.mjs"'));
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until<T>(what: string, timeoutMs: number, look: () => T | null | Promise<T | null>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await look();
    if (found !== null) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port")),
      );
    });
  });

/** The app's environment: nothing of the user's session, so it finds no real data dir, service, tray or display. */
export function environment(home: string, cortexPort: number, runnerPort: number): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    HOME: home,
    [brandEnv("CORTEX_HOME")]: join(home, "cortex"),
    [brandEnv("CORTEX_PORT")]: String(cortexPort),
    [brandEnv("RUNNER_HOME")]: join(home, "runner"),
    [brandEnv("RUNNER_PORT")]: String(runnerPort),
    [brandEnv("USER_HOME")]: home,
    [brandEnv("POLLERS")]: "0",
  };
}

export const killGroup = (app: ChildProcess) => {
  try {
    process.kill(-app.pid!, "SIGKILL");
  } catch {
    // Already gone, as it should be.
  }
};
