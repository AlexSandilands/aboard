import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv } from "@repo/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { PROCESS_TEST_TIMEOUT } from "./test/timeouts.ts";

// main.ts as a process: a running server stamps its lines (logging.ts), and a one-shot command's output, which scripts
// read (self-update compares `--version` exactly, the SSH install parses `pair --json`), stays as printed.

const MAIN = new URL("./main.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const home = mkdtempSync(join(tmpdir(), "main-test-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** An env that points every folder the server writes to at the throwaway `home`, never the real data dir. */
const env = (): NodeJS.ProcessEnv => {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith(brandEnv(""))));
  return {
    ...kept,
    [brandEnv("HOME")]: join(home, "data"),
    [brandEnv("USER_HOME")]: home,
    [brandEnv("PORT")]: "0",
    [brandEnv("POLLERS")]: "0",
    T3CODE_HOME: join(home, "t3"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    COPILOT_HOME: join(home, "copilot"),
    CODEX_HOME: join(home, "codex"),
    NODE_NO_WARNINGS: "1",
  };
};

/**
 * Preloaded to stand in for an Electron utilityProcess: a `process.parentPort`, and a timer that keeps the loop alive as
 * a real port does. A command that doesn't end itself runs into the timer, which says so in the output; it is well
 * past a slow start and well inside the test's own timeout.
 */
const UTILITY_PROCESS = `data:text/javascript,${encodeURIComponent(
  "process.parentPort = {}; setTimeout(() => { console.log('still running'); process.exit(1); }, 90_000);",
)}`;

/** Runs main.ts with `args`; with `until`, stops it once stdout matches. */
function run(args: string[], until?: RegExp, preload: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    const imports = ["tsx", ...preload].flatMap((module) => ["--import", module]);
    const child = spawn(process.execPath, [...imports, MAIN, ...args], { env: env(), stdio: "pipe" });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (until?.test(out)) child.kill();
    });
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", () => resolve(out));
  });
}

const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /;

describe("main.ts output", () => {
  it(
    "prints --version as it is, unstamped",
    async () => {
      expect(await run(["--version"])).toBe(`${BRAND.version}\n`);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "stamps every line of a running server with the time in ISO UTC",
    async () => {
      const out = await run(["--runner"], /MCP endpoint/);
      const lines = out.trimEnd().split("\n");
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) expect(line).toMatch(STAMP);
      expect(out).toContain(`[${BRAND.id}] listening on http://127.0.0.1:`);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "ends a one-shot command by itself, output whole, when run as a utilityProcess",
    async () => {
      // Without the exit, the parent port's stand-in keeps it running until the test's timeout.
      expect(await run(["--version"], undefined, [UTILITY_PROCESS])).toBe(`${BRAND.version}\n`);
      expect(await run(["--help"], undefined, [UTILITY_PROCESS])).toContain(`${BRAND.id}-server connect status`);
    },
    PROCESS_TEST_TIMEOUT,
  );
});
