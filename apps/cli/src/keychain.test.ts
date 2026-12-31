import { describe, expect, it } from "vitest";
import { systemKeychain, type RunTool } from "./keychain.ts";

/** A tool that keeps what it is given, and every word it was started with. */
function tools(reads: string) {
  const started: string[] = [];
  const typed: string[] = [];
  const run: RunTool = async (command, args, input = "") => {
    started.push([command, ...args].join(" "));
    typed.push(input);
    return { code: 0, out: `${reads}\n` };
  };
  return { run, started, typed };
}

describe("the system's keychain", () => {
  it.each(["linux", "darwin"] as const)("never puts the key among a command's words, on %s", async (platform) => {
    const { run, started, typed } = tools("s3cret");
    const keychain = systemKeychain(platform, { DISPLAY: ":0" }, run)!;
    expect(await keychain.store("d1", "s3cret")).toBe(true);
    expect(await keychain.read("d1")).toBe("s3cret");
    await keychain.remove("d1");
    expect(started.join("\n")).not.toContain("s3cret");
    expect(typed.join("\n")).toContain("s3cret");
  });

  it("isn't used where nobody could unlock it, nor on Windows", () => {
    expect(systemKeychain("linux", {})).toBeNull();
    expect(systemKeychain("win32", {})).toBeNull();
  });
});
