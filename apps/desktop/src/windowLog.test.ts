import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pageForLog, writeWindowLog } from "./windowLog.ts";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "window-log-"));
  path = join(dir, "logs", "window.log");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const at = new Date("2026-01-02T03:04:05.000Z");

describe("writeWindowLog", () => {
  it("keeps the full address out", () => {
    writeWindowLog(path, "crashed", "https://user:pass@cortex.example.com/b/abc/?task=12&code=secret#part", at);
    expect(readFileSync(path, "utf8")).toBe("2026-01-02T03:04:05.000Z crashed (https://cortex.example.com)\n");
    expect(pageForLog("data:text/html,<p>secret</p>")).toBe("the app's own page");
    expect(pageForLog("not a url secret")).toBe("an unknown page");
  });
});
