import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { applySwitch, replacedDir, requestSwitch, stagedDir } from "./staged.ts";

// The switch to a server move's copy, on the data dir alone (ADR 0043).

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("switching to the copy", () => {
  it("puts the data in use aside with Litestream's state of it, and the copy in its place", () => {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-switch-`));
    dirs.push(home);
    const moveId = "abcdefgh12345678";
    writeFileSync(join(home, SERVER_DB_FILE), "in use");
    mkdirSync(join(home, `.${SERVER_DB_FILE}-litestream`, "ltx"), { recursive: true });
    mkdirSync(stagedDir(home, moveId), { recursive: true });
    writeFileSync(join(stagedDir(home, moveId), SERVER_DB_FILE), "the copy");
    writeFileSync(join(home, "server.log"), "kept");

    requestSwitch(home, moveId);
    expect(applySwitch(home)).toBe(moveId);

    expect(readFileSync(join(home, SERVER_DB_FILE), "utf8")).toBe("the copy");
    // Litestream starts on the copy afresh, not from the position it had in the file it replaced.
    expect(existsSync(join(home, `.${SERVER_DB_FILE}-litestream`))).toBe(false);
    const before = replacedDir(home, moveId);
    expect(readFileSync(join(before, SERVER_DB_FILE), "utf8")).toBe("in use");
    expect(existsSync(join(before, `.${SERVER_DB_FILE}-litestream`, "ltx"))).toBe(true);
    expect(readFileSync(join(home, "server.log"), "utf8")).toBe("kept");
    // Once done, a start does nothing more.
    expect(applySwitch(home)).toBeNull();
  });
});
