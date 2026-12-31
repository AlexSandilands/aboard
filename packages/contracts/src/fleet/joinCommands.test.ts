import { describe, expect, it } from "vitest";
import type { JoinAddress } from "./fleet.ts";
import { canJoinAt, joinCommands, joinUrlFrom } from "./joinCommands.ts";

describe("the command to run on the machine", () => {
  it("takes the address as typed", () => {
    expect(joinUrlFrom(" https://board.example.com/settings ")).toBe("https://board.example.com");
    expect(joinUrlFrom("100.101.102.103:4317")).toBe("http://100.101.102.103:4317");
    expect(joinUrlFrom("HTTPS://me:secret@Board.example.com:443")).toBe("https://board.example.com");
    expect(joinUrlFrom("[fd7a:115c:a1e0::1]:4319/")).toBe("http://[fd7a:115c:a1e0::1]:4319");
    expect(joinUrlFrom("https://bücher.example:65535")).toBe("https://bücher.example:65535");
    const wrong = ["", "two words", "ftp://board.example.com", "https://", "https://a;b", "https://a.b\\c"];
    for (const none of [...wrong, "board.example.com:99999", "board.example.com:0"])
      expect(joinUrlFrom(none)).toBeNull();
  });

  it("needs a board that answers there: one that listens, or https in front of it", () => {
    const url = "http://100.101.102.103:4317";
    expect(canJoinAt(url, { url, listens: true, fixed: false })).toBe(true);
    expect(canJoinAt(url, { url, listens: false, fixed: false })).toBe(false);
    expect(canJoinAt("https://board.example.com", { url, listens: false, fixed: false })).toBe(true);
    expect(canJoinAt(null, { url: null, listens: true, fixed: false })).toBe(false);
  });

  describe("the lines to paste", () => {
    const url = "http://100.85.171.17:4319";
    const code = { code: "222S-W6Q2" };
    const fleet = (over: Partial<JoinAddress> = {}, releaseAvailable = true) => ({
      joinAddress: { url, listens: true, fixed: false, ...over },
      version: "9.8.7-rc.1",
      releaseAvailable,
      releaseUrl: null,
    });

    // The server's version, whatever this page was built as: a tab may be open since before an update.
    it("are one that installs the server's version and joins, and one for a machine with the runner", () => {
      const commands = joinCommands(url, fleet(), code, "");
      expect(commands?.install).toMatch(
        /^curl -fsSL https:\/\/.+\/v9\.8\.7-rc\.1\/install-runner\.sh \| sh -s -- --join http:\/\/100\.85\.171\.17:4319 222S-W6Q2$/,
      );
      expect(commands?.connect).toMatch(/-server connect http:\/\/100\.85\.171\.17:4319 222S-W6Q2$/);
      const files = joinCommands(url, { ...fleet(), releaseUrl: "http://files.test/r" }, code, "");
      expect(files?.install).toContain("sh -s -- --base-url http://files.test/r --join ");
    });

    it("have nothing to install from a server run from source", () => {
      expect(joinCommands(url, fleet({}, false), code, "")).toMatchObject({
        install: null,
        connect: expect.stringContaining("connect http://100.85.171.17:4319 222S-W6Q2"),
      });
    });

    it("are there only with a code, at an address the machine can reach, as the warning says", () => {
      // Not listening beyond this computer: a copyable command would never connect.
      expect(joinCommands(url, fleet({ listens: false }), code, "")).toBeNull();
      expect(joinCommands(url, fleet(), null, "")).toBeNull();
      const proxied = joinCommands("https://board.example.com", fleet({ listens: false }), code, "/b/k3f9x2ab");
      expect(proxied?.install).toContain(" --join https://board.example.com/b/k3f9x2ab 222S-W6Q2");
    });
  });
});
