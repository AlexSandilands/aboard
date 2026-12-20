import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { shellQuoted } from "./deployKey.ts";

describe("a path in GIT_SSH_COMMAND", () => {
  it.skipIf(process.platform === "win32")("reaches ssh as it is, whatever a temp folder's name holds", () => {
    for (const path of ["/tmp/u$er/key", "/tmp/a`b`/key", '/tmp/say "hi"/key', "/tmp/it's/key", "/tmp/$(id)/key"]) {
      const said = execFileSync("sh", ["-c", `printf %s ${shellQuoted(path)}`], { encoding: "utf8" });
      expect(said).toBe(path);
    }
  });

  it("uses forward slashes, which git's sh reads on Windows", () => {
    expect(shellQuoted("C:\\Users\\me\\AppData\\Local\\Temp\\key")).toBe("'C:/Users/me/AppData/Local/Temp/key'");
  });
});
