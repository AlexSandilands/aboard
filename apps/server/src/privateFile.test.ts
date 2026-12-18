import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPrivateJson, restrictOnWindows, writePrivateJson } from "./privateFile.ts";

// Files that hold a credential (a runner's connection.json): readable by the user alone, on every platform (U-C1c).

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a private file", () => {
  it.skipIf(process.platform === "win32")("is 0600 where there are mode bits", () => {
    const dir = mkdtempSync(join(tmpdir(), "private-"));
    dirs.push(dir);
    const path = join(dir, "connection.json");
    writePrivateJson(path, { token: "a.b" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readPrivateJson(path)).toEqual({ token: "a.b" });
  });

  it("keeps only this user's entry in its ACL on Windows, and says so when it can't", () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const run = ((file: string, args: readonly string[]) => {
      calls.push({ file, args });
      return Buffer.from("");
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    expect(restrictOnWindows("C:\\data\\connection.json", run)).toBe(true);
    expect(calls).toEqual([
      {
        file: "icacls",
        args: ["C:\\data\\connection.json", "/inheritance:r", "/grant:r", expect.stringMatching(/:F$/)],
      },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = (() => {
      throw new Error("icacls: not found");
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    expect(restrictOnWindows("C:\\data\\connection.json", failing)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("readable by this user alone"));
  });

  /** A fake icacls: records each call, lists `entries` as the ACL, and runs `during` once, as the repair starts. */
  const fakeIcacls = (entries: string[], during?: () => void) => {
    const calls: string[][] = [];
    const run = ((_file: string, args: readonly string[]) => {
      calls.push([...args]);
      if (calls.length === 1) during?.();
      return args.length === 1
        ? `${args[0]} ${entries.join("\n    ")}\nSuccessfully processed 1 files; Failed processing 0 files\n`
        : "";
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    return { calls, run };
  };
  const me = userInfo().username;
  const existing = (token = "a.b") => {
    const dir = mkdtempSync(join(tmpdir(), "private-"));
    dirs.push(dir);
    const path = join(dir, "connection.json");
    writeFileSync(path, JSON.stringify({ token }));
    return { dir, path };
  };

  it("on Windows, takes an existing file's ACL back to this user's entry in place as it is first read (R14, R7, R3)", () => {
    const { dir, path } = existing();
    const before = statSync(path).ino;
    const { calls, run } = fakeIcacls([`HOST\\${me}:(F)`, "BUILTIN\\Users:(R)", "HOST\\guest:(RX)"]);
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "a.b" });
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "a.b" });
    // The user's entry alone, then every other one named, even one added to the file by name. Once per file and
    // process: the runner reads it every 2 seconds. The file itself is never written.
    expect(calls).toEqual([
      [path, "/inheritance:r", "/grant:r", `${me}:F`],
      [path],
      [path, "/remove", "BUILTIN\\Users", "HOST\\guest"],
    ]);
    expect(statSync(path).ino).toBe(before);
    expect(readdirSync(dir)).toEqual(["connection.json"]);
  });

  it("on Windows, leaves the file as it is when the repair fails, and tries again on the next read (R2)", () => {
    const { dir, path } = existing();
    const before = statSync(path).ino;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let tries = 0;
    const failing = (() => {
      tries++;
      throw new Error("icacls: timed out");
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    expect(readPrivateJson(path, { platform: "win32", run: failing })).toEqual({ token: "a.b" });
    expect(readPrivateJson(path, { platform: "win32", run: failing })).toEqual({ token: "a.b" });
    expect(tries).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("readable by this user alone"));
    expect(statSync(path).ino).toBe(before);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ token: "a.b" }));
    expect(readdirSync(dir)).toEqual(["connection.json"]);
  });

  it("on Windows, never puts back a file another process removed or replaced during the repair (R3)", () => {
    const removed = existing("old");
    readPrivateJson(removed.path, {
      platform: "win32",
      run: fakeIcacls([`HOST\\${me}:(F)`], () => rmSync(removed.path)).run,
    });
    expect(readdirSync(removed.dir)).toEqual([]);

    const replaced = existing("old");
    readPrivateJson(replaced.path, {
      platform: "win32",
      run: fakeIcacls([`HOST\\${me}:(F)`], () => writeFileSync(replaced.path, JSON.stringify({ token: "new" }))).run,
    });
    expect(JSON.parse(readFileSync(replaced.path, "utf8"))).toEqual({ token: "new" });
  });

  it("on Windows, writes no secret it couldn't restrict, and a read after a good write repairs nothing (R2)", () => {
    const { dir, path } = existing("old");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = (() => {
      throw new Error("icacls: timed out");
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    expect(() => writePrivateJson(path, { token: "new" }, { platform: "win32", run: failing })).toThrow(
      /readable by this user alone/,
    );
    expect(readdirSync(dir)).toEqual(["connection.json"]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ token: "old" });

    const { calls, run } = fakeIcacls([`HOST\\${me}:(F)`]);
    writePrivateJson(path, { token: "new" }, { platform: "win32", run });
    expect(calls).toEqual([
      [expect.stringMatching(/connection\.json\.\d+\..+\.tmp$/), "/inheritance:r", "/grant:r", `${me}:F`],
    ]);
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "new" });
    expect(calls).toHaveLength(1);
    expect(readdirSync(dir)).toEqual(["connection.json"]);
  });
});
