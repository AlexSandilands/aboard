import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionSharingFile, SESSION_SHARING_FILE } from "./sessionSharing.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-share-sessions-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the machine's own Share session history switch", () => {
  it("is on while there is no file", () => {
    expect(createSessionSharingFile(tempDir()).read()).toBe(true);
  });

  it("reads what its owner wrote", () => {
    const dir = tempDir();
    const file = createSessionSharingFile(dir);
    file.write(false);
    expect(file.read()).toBe(false);
    const path = join(dir, SESSION_SHARING_FILE);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ share: false, at: expect.any(String) });
    file.write(true);
    expect(file.read()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("is written for its owner only", () => {
    const dir = tempDir();
    createSessionSharingFile(dir).write(false);
    expect(statSync(join(dir, SESSION_SHARING_FILE)).mode & 0o777).toBe(0o600);
  });

  it("is off when the file can't be read, said once", () => {
    const dir = tempDir();
    const log = { warn: vi.fn<(message: string) => void>() };
    const file = createSessionSharingFile(dir, log);
    writeFileSync(join(dir, SESSION_SHARING_FILE), "{ not json", { mode: 0o600 });
    expect(file.read()).toBe(false);
    expect(file.read()).toBe(false);
    expect(log.warn).toHaveBeenCalledOnce();
    // A file of the wrong shape is no better.
    writeFileSync(join(dir, SESSION_SHARING_FILE), JSON.stringify({ share: "yes" }), { mode: 0o600 });
    expect(file.read()).toBe(false);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});
