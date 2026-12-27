import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WINDOW_LOG_MAX_BYTES, pageForLog, writeWindowLog } from "./windowLog.ts";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "window-log-"));
  path = join(dir, "logs", "window.log");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const at = new Date("2026-01-02T03:04:05.000Z");

describe("writeWindowLog", () => {
  it("adds a line, making the folder first", () => {
    writeWindowLog(path, "crashed, exit code 5", "http://127.0.0.1:4319/", at);
    writeWindowLog(path, "killed, exit code 9", "", at);
    expect(readFileSync(path, "utf8")).toBe(
      "2026-01-02T03:04:05.000Z crashed, exit code 5 (http://127.0.0.1:4319)\n" +
        "2026-01-02T03:04:05.000Z killed, exit code 9 (no page)\n",
    );
  });

  it("keeps the full address out", () => {
    writeWindowLog(path, "crashed", "https://user:pass@cortex.example.com/b/abc/?task=12&code=secret#part", at);
    expect(readFileSync(path, "utf8")).toBe("2026-01-02T03:04:05.000Z crashed (https://cortex.example.com)\n");
    expect(pageForLog("data:text/html,<p>secret</p>")).toBe("the app's own page");
    expect(pageForLog("not a url secret")).toBe("an unknown page");
  });

  it("drops the oldest lines past the limit, never part of one", () => {
    writeWindowLog(path, "first", "", at);
    const old = `${"é".repeat(49)}\n`;
    writeFileSync(path, old.repeat(Math.ceil(WINDOW_LOG_MAX_BYTES / Buffer.byteLength(old))));
    writeWindowLog(path, "newest", "", at);
    expect(statSync(path).size).toBeLessThanOrEqual(WINDOW_LOG_MAX_BYTES);
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(1000);
    expect(lines.pop()).toBe("2026-01-02T03:04:05.000Z newest (no page)");
    expect(new Set(lines)).toEqual(new Set([old.trimEnd()]));
  });
});
