import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brandEnv } from "@repo/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { PROCESS_TEST_TIMEOUT } from "./test/timeouts.ts";

// Real processes, as only one can hang in its own exit. A named pipe nobody writes to stands in for a folder that never
// answers: opening it holds a file thread for good.

const home = mkdtempSync(join(tmpdir(), "end-process-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const posix = process.platform !== "win32";
const pipe = join(home, "pipe");
if (posix) execFileSync("mkfifo", [pipe]);

const STUCK = `import { open } from "node:fs/promises"; void open(${JSON.stringify(pipe)}, "r");`;
/** Well past the 2 seconds a stuck call gets, and short of the test's own limit, so that a hang is what fails. */
const HUNG_MS = 40_000;

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
}

/** Runs `file` until it ends by itself; asked to stop once its output matches `stopAt`. */
function run(
  file: string,
  {
    args = [],
    preload = [],
    env = {},
    stopAt,
  }: {
    preload?: string[];
    args?: string[];
    env?: NodeJS.ProcessEnv;
    stopAt?: RegExp;
  } = {},
): Promise<Ended> {
  return new Promise((resolve, reject) => {
    const kept = Object.entries(process.env).filter(([key]) => !key.startsWith(brandEnv("")));
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), ...preload, file, ...args], {
      env: { ...Object.fromEntries(kept), NODE_NO_WARNINGS: "1", ...env },
      stdio: "pipe",
    });
    let out = "";
    let hung: NodeJS.Timeout | undefined;
    let asked = false;
    const limit = () => {
      clearTimeout(hung);
      hung = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`it never ended:\n${out}`));
      }, HUNG_MS);
    };
    const add = (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (stopAt?.test(out) && !asked) {
        asked = true;
        limit();
        // The line comes just before the server listens for the signal.
        setTimeout(() => child.kill("SIGTERM"), 500);
      }
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(hung);
      resolve({ code, signal, out });
    });
    limit();
  });
}

const source = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
let scripts = 0;
function script(body: string): string {
  const file = join(home, `script-${++scripts}.mjs`);
  writeFileSync(file, `import { closeAndEnd } from ${source("./endProcess.ts")};\n${body}`);
  return file;
}

describe.concurrent("ending the process", () => {
  it(
    "keeps its code, at once, with nothing stuck",
    async () => {
      const file = script(`const from = Date.now();
        process.on("exit", (code) => console.log("exit", code, Date.now() - from < 1000));
        await closeAndEnd(async () => {}, 75);`);
      expect(await run(file)).toMatchObject({ code: 75, signal: null, out: "exit 75 true\n" });
    },
    PROCESS_TEST_TIMEOUT,
  );

  it.skipIf(!posix)(
    "ends as a failure with a read that never returns, once closed and with the exit handlers run",
    async () => {
      const ended = await run(
        script(`import { open } from "node:fs/promises";
          import { createFolderLooks } from ${source("./fleet/runner/folderLooks.ts")};
          import { createFolderGate, foldersBeingRead } from ${source("./fleet/runner/folderReads.ts")};
          const stuck = () => open(${JSON.stringify(pipe)}, "r");
          // Both are given up on first, as a runner's are long before it ends.
          await createFolderGate({ open: stuck, ms: 50, drive: async (folder) => folder })("/nas/app");
          await createFolderLooks().read("/nas/other", stuck, Date.now() + 50);
          process.on("exit", (code) => console.log("exit", code));
          await closeAndEnd(async () => console.log("closed"), 75, { folders: foldersBeingRead });`),
      );
      expect(ended).toMatchObject({ code: null, signal: "SIGKILL" });
      expect(ended.out).toMatch(/^closed\n.*FSReqPromise, reading \/nas\/app, \/nas\/other\nexit 75\n$/);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "ends a process that starts again though closing never does, or fails",
    async () => {
      const never = script(`await closeAndEnd(() => new Promise(() => {}), 75, { closeMs: 200 });`);
      expect(await run(never)).toMatchObject({ code: 75, signal: null });
      const fails = script(`await closeAndEnd(() => Promise.reject(new Error("no")), 75);`);
      expect(await run(fails)).toMatchObject({ code: 75, signal: null });
    },
    PROCESS_TEST_TIMEOUT,
  );
});

describe.skipIf(!posix).concurrent("a server with a read that never returns", () => {
  const preload = ["--import", `data:text/javascript,${encodeURIComponent(STUCK)}`];
  const env = (name: string): NodeJS.ProcessEnv => ({
    // The service looks for a runner's folder in the home folder too, and would take the user's own.
    HOME: join(home, `${name}-user`),
    [brandEnv("HOME")]: join(home, name),
    [brandEnv("RUNNER_HOME")]: join(home, name),
    [brandEnv("USER_HOME")]: home,
    [brandEnv("PORT")]: "0",
    [brandEnv("RUNNER_PORT")]: "0",
    [brandEnv("POLLERS")]: "0",
    T3CODE_HOME: join(home, "t3"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    COPILOT_HOME: join(home, "copilot"),
    CODEX_HOME: join(home, "codex"),
  });
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  /** The last connection to a database takes its `-wal` file away as it closes, which a process that is killed doesn't. */
  const leftOpen = (name: string) =>
    readdirSync(join(home, name), { recursive: true }).filter((file) => String(file).endsWith("-wal"));

  it.each(["--runner", "--service"])(
    "stops when asked, its databases closed (%s)",
    async (flag) => {
      const name = flag.slice(2);
      const ended = await run(main, { args: [flag], preload, env: env(name), stopAt: /listening on/ });
      expect(ended).toMatchObject({ code: null, signal: "SIGTERM" });
      expect(ended.out).toContain("ending without waiting");
      expect(existsSync(join(home, name))).toBe(true);
      expect(leftOpen(name)).toEqual([]);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "ends as a failure when it can't start",
    async () => {
      const ended = await run(main, {
        args: ["--runner"],
        preload,
        env: { ...env("bad"), [brandEnv("PORT")]: "none" },
      });
      expect(ended).toMatchObject({ code: null, signal: "SIGKILL" });
    },
    PROCESS_TEST_TIMEOUT,
  );
});
