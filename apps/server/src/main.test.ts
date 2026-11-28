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

/** Runs main.ts with `args`; with `until`, stops it once stdout matches. */
function run(args: string[], until?: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", MAIN, ...args], { env: env(), stdio: "pipe" });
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
    "prints pair --json as one line of JSON, unstamped",
    async () => {
      const out = await run(["pair", "--json"]);
      expect(out.endsWith("\n") && !out.trimEnd().includes("\n")).toBe(true);
      expect(JSON.parse(out)).toMatchObject({ code: expect.any(String), instanceId: expect.any(String) });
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
});
