import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, type UserInfo } from "node:os";
import { execFileSync } from "node:child_process";
import { join, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrivateJson, readPrivateJson, restrictOnWindows, windowsTool, writePrivateJson } from "./privateFile.ts";
import { PROCESS_TEST_TIMEOUT } from "./test/timeouts.ts";

// Files that hold a credential (a runner's connection.json): readable by the user alone, on every platform (U-C1c).

/** A name no word of the script has in it, as the real one may ("riv" is in "private"). */
const USERNAME = "kay-the-user";
// An earlier file of this worker may have loaded privateFile.ts with the real node:os.
vi.hoisted(() => vi.resetModules());
vi.mock("node:os", async (original) => {
  const os = await original<{ userInfo: () => UserInfo<string> }>();
  return { ...os, userInfo: () => ({ ...os.userInfo(), username: USERNAME }) };
});

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

  /** A fake powershell.exe: records each call and its file, and answers as the script does when the DACL is right. */
  const fakePowerShell = (answer: () => string = () => "private S-1-5-21-1-2-3-1001\r\n") => {
    const calls: Array<{ file: string; args: readonly string[]; path: string | undefined }> = [];
    const run = ((file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ file, args, path: options.env?.PRIVATE_FILE_PATH });
      return answer();
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    return { calls, run };
  };
  const failing = (why = "Exception calling SetAccessControl") => {
    let tries = 0;
    const run = (() => {
      tries++;
      throw new Error(why);
    }) as unknown as Parameters<typeof restrictOnWindows>[1];
    return { run, tries: () => tries };
  };
  const scriptOf = (args: readonly string[]) => Buffer.from(args.at(-1)!, "base64").toString("utf16le");
  const existing = (token = "a.b") => {
    const dir = mkdtempSync(join(tmpdir(), "private-"));
    dirs.push(dir);
    const path = join(dir, "connection.json");
    writeFileSync(path, JSON.stringify({ token }));
    return { dir, path };
  };

  it("on Windows, sets one protected entry for this process's SID, never a name, and checks it by SID (R1)", () => {
    vi.stubEnv("USERNAME", USERNAME);
    const { calls, run } = fakePowerShell();
    expect(restrictOnWindows("C:\\data\\connection.json", run)).toBe(true);
    expect(calls).toEqual([
      {
        // By its path: a `powershell` earlier on PATH would run in its place.
        file: windowsTool("WindowsPowerShell\\v1.0\\powershell.exe"),
        args: expect.arrayContaining(["-NoProfile", "-NonInteractive", "-EncodedCommand"]),
        path: "C:\\data\\connection.json",
      },
    ]);
    expect(win32.isAbsolute(calls[0]!.file)).toBe(true);
    const script = scriptOf(calls[0]!.args);
    // The token's SID: a short name could be a local account's as well as the domain user's, and no name is passed.
    expect(script).toContain("[Security.Principal.WindowsIdentity]::GetCurrent().User");
    expect(script).toContain("SetAccessRuleProtection($true, $false)");
    expect(script).not.toContain(USERNAME);
    expect(calls[0]!.args.join(" ")).not.toContain(USERNAME);
    // The path is never part of the script, so nothing in it runs.
    expect(script).not.toContain("connection.json");
  });

  it("finds Windows' own tools in the system folder, not on PATH", () => {
    expect(windowsTool("whoami.exe", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\whoami.exe");
    expect(windowsTool("WindowsPowerShell\\v1.0\\powershell.exe", {})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  it("on Windows, counts it a failure when the SID, the update or the check fails, and says so (R1)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(restrictOnWindows("C:\\data\\connection.json", failing("Cannot find the SID").run)).toBe(false);
    expect(restrictOnWindows("C:\\data\\connection.json", failing().run)).toBe(false);
    expect(restrictOnWindows("C:\\data\\connection.json", fakePowerShell(() => "").run)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("readable by this user alone"));
  });

  it("on Windows, sets an existing file's DACL in place as it is first read, once a process (R14, R7, R3)", () => {
    const { dir, path } = existing();
    const before = statSync(path).ino;
    const { calls, run } = fakePowerShell();
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "a.b" });
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "a.b" });
    expect(calls.map((c) => c.path)).toEqual([path]);
    expect(statSync(path).ino).toBe(before);
    expect(readdirSync(dir)).toEqual(["connection.json"]);
  });

  it("on Windows, leaves the file as it is when that fails, and tries again on the next read (R2)", () => {
    const { dir, path } = existing();
    const before = statSync(path).ino;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { run, tries } = failing();
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "a.b" });
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "a.b" });
    expect(tries()).toBe(2);
    expect(statSync(path).ino).toBe(before);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ token: "a.b" }));
    expect(readdirSync(dir)).toEqual(["connection.json"]);
  });

  it("on Windows, never puts back a file another process removed or replaced during the repair (R3)", () => {
    const removed = existing("old");
    readPrivateJson(removed.path, {
      platform: "win32",
      run: fakePowerShell(() => {
        rmSync(removed.path);
        return "private S-1-5-21-1\n";
      }).run,
    });
    expect(readdirSync(removed.dir)).toEqual([]);

    const replaced = existing("old");
    readPrivateJson(replaced.path, {
      platform: "win32",
      run: fakePowerShell(() => {
        writeFileSync(replaced.path, JSON.stringify({ token: "new" }));
        return "private S-1-5-21-1\n";
      }).run,
    });
    expect(JSON.parse(readFileSync(replaced.path, "utf8"))).toEqual({ token: "new" });
  });

  it("on Windows, writes no secret it couldn't restrict, and a read after a good write sets nothing again (R2)", () => {
    const { dir, path } = existing("old");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => writePrivateJson(path, { token: "new" }, { platform: "win32", run: failing().run })).toThrow(
      /readable by this user alone/,
    );
    expect(readdirSync(dir)).toEqual(["connection.json"]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ token: "old" });

    const { calls, run } = fakePowerShell();
    writePrivateJson(path, { token: "new" }, { platform: "win32", run });
    expect(calls.map((c) => c.path)).toEqual([expect.stringMatching(/connection\.json\.\d+\..+\.tmp$/)]);
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "new" });
    expect(calls).toHaveLength(1);
    expect(readdirSync(dir)).toEqual(["connection.json"]);
  });

  it("on Windows, creates no file it couldn't restrict, and a read after a good create sets nothing again", () => {
    const dir = mkdtempSync(join(tmpdir(), "private-"));
    dirs.push(dir);
    const path = join(dir, "cookie-secret.json");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => createPrivateJson(path, { secret: "s" }, { platform: "win32", run: failing().run })).toThrow(
      /readable by this user alone/,
    );
    // Neither the file nor its temp copy.
    expect(readdirSync(dir)).toEqual([]);

    const { calls, run } = fakePowerShell();
    createPrivateJson(path, { secret: "s" }, { platform: "win32", run });
    expect(calls.map((c) => c.path)).toEqual([expect.stringMatching(/cookie-secret\.json\.\d+\..+\.tmp$/)]);
    expect(readdirSync(dir)).toEqual(["cookie-secret.json"]);
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ secret: "s" });
    expect(calls).toHaveLength(1);
  });

  it("on Windows, keeps a file already there as it was, and repairs it on its first read", () => {
    const { dir, path } = existing("theirs");
    const { calls, run } = fakePowerShell();
    createPrivateJson(path, { token: "mine" }, { platform: "win32", run });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ token: "theirs" });
    expect(readdirSync(dir)).toEqual(["connection.json"]);
    // Only the temp copy was restricted: the file that was there isn't counted as done.
    expect(calls).toHaveLength(1);
    expect(readPrivateJson(path, { platform: "win32", run })).toEqual({ token: "theirs" });
    expect(calls.map((c) => c.path).at(-1)).toBe(path);
    readPrivateJson(path, { platform: "win32", run });
    expect(calls).toHaveLength(2);
  });

  // The only check against Windows itself: everything above fakes powershell.exe.
  it.runIf(process.platform === "win32")(
    "on Windows, leaves only this user's SID on a file that had an inherited entry and one granted by SID",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "private-"));
      dirs.push(dir);
      // Windows' own tools by their path: Git for Windows' coreutils `whoami` is on the CI runner's PATH.
      const icacls = (...args: string[]) => execFileSync(windowsTool("icacls.exe"), args, { stdio: "ignore" });
      // Everyone, inherited from the folder; Users, granted on the file itself.
      icacls(dir, "/grant", "*S-1-1-0:(OI)(CI)R");
      const path = join(dir, "connection.json");
      writeFileSync(path, JSON.stringify({ token: "old" }));
      icacls(path, "/grant", "*S-1-5-32-545:R");
      const me = /"(S-1-[\d-]+)"/.exec(
        execFileSync(windowsTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }),
      )![1];
      const aclOf = (file: string) =>
        JSON.parse(
          execFileSync(
            windowsTool("WindowsPowerShell\\v1.0\\powershell.exe"),
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "$a = [IO.File]::GetAccessControl($env:PRIVATE_FILE_PATH); " +
                "ConvertTo-Json -Compress -InputObject @{ protected = $a.AreAccessRulesProtected; rules = " +
                "@($a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object " +
                "{ '{0} {1} {2}' -f $_.IdentityReference.Value, $_.AccessControlType, $_.FileSystemRights }) }",
            ],
            { encoding: "utf8", env: { ...process.env, PRIVATE_FILE_PATH: file } },
          ),
        ) as { protected: boolean; rules: string[] | string };
      // One look per file and moment: each starts PowerShell, which is slow on a busy runner. Each rule is
      // `<SID> <Allow|Deny> <rights>`.
      const look = (file: string) => {
        const acl = aclOf(file);
        return { protected: acl.protected, rules: [acl.rules].flat() };
      };
      const onlyMine = { protected: true, rules: [`${me} Allow FullControl`] };
      const before = look(path).rules.map((rule) => rule.split(" ")[0]);
      expect(before).toEqual(expect.arrayContaining(["S-1-1-0", "S-1-5-32-545"]));

      expect(readPrivateJson(path)).toEqual({ token: "old" });
      expect(look(path)).toEqual(onlyMine);
      // Still ours to read, straight after the repair, and to write.
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ token: "old" });
      writePrivateJson(path, { token: "new" });
      expect(readPrivateJson(path)).toEqual({ token: "new" });
      expect(look(path)).toEqual(onlyMine);
      const fresh = join(dir, "machine-tokens.json");
      writePrivateJson(fresh, { token: "t" });
      expect(look(fresh)).toEqual(onlyMine);
      const created = join(dir, "cookie-secret.json");
      createPrivateJson(created, { secret: "s" });
      expect(look(created)).toEqual(onlyMine);
      expect(readdirSync(dir).sort()).toEqual(["connection.json", "cookie-secret.json", "machine-tokens.json"]);
      // So CI's log shows it ran: the only check of the script against Windows itself.
      process.stdout.write(`[privateFile win32] SID-only ACL verified for ${me}\n`);
    },
    PROCESS_TEST_TIMEOUT,
  );
});
