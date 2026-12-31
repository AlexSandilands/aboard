import { describe, expect, it } from "vitest";
import type { ServerMoveView } from "./serverMoves.ts";
import {
  beforeTheMove,
  moveHeadline,
  platformName,
  runnerLine,
  serverCounts,
  stageLine,
  verifyProblems,
} from "./serverMoveWords.ts";

describe("beforeTheMove", () => {
  const host = { port: 4400, serveSocket: "/home/me/.cortex/serve/tailscale.sock", platform: "linux" };

  it("points tailscale serve at the socket the new Cortex listens on for Tailscale sign-in", () => {
    expect(beforeTheMove("tailscale", host, "https://engine.tail1234.ts.net")).toMatchObject({
      command: "tailscale serve --bg unix:/home/me/.cortex/serve/tailscale.sock",
    });
  });

  it("says Tailscale sign-in can't be had on Windows, and an older runner elsewhere gets the usual path (R11)", () => {
    const windows = { port: 4400, serveSocket: null, platform: "win32" };
    const none = beforeTheMove("tailscale", windows, "https://engine.tail1234.ts.net");
    expect(none.command).toBeNull();
    expect(none.before).toContain("Windows");
    const older = beforeTheMove("tailscale", { ...windows, platform: "linux" }, "https://engine.tail1234.ts.net");
    expect(older.command).toBe("tailscale serve --bg unix:<its Cortex data folder>/serve/tailscale.sock");
  });

  it("quotes a socket path with spaces or quotes as one shell argument (R10)", () => {
    const at = (serveSocket: string) =>
      beforeTheMove("tailscale", { ...host, serveSocket }, "https://engine.tail1234.ts.net").command;
    expect(at("/srv/Team Board/serve/tailscale.sock")).toBe(
      "tailscale serve --bg 'unix:/srv/Team Board/serve/tailscale.sock'",
    );
    expect(at("/srv/it's $(here)/tailscale.sock")).toBe(
      `tailscale serve --bg 'unix:/srv/it'\\''s $(here)/tailscale.sock'`,
    );
  });

  it("gives the tailscale serve line for the port for another sign-in at a tailnet address", () => {
    expect(beforeTheMove("passkey", host, "https://engine.tail1234.ts.net")).toMatchObject({
      command: "tailscale serve --bg 4400",
    });
  });

  it("asks for a proxy for the rest", () => {
    const proxy = beforeTheMove("passkey", host, "https://board.example.com");
    expect(proxy.command).toBeNull();
    expect(proxy.before).toContain("port 4400");
    // One that only starts like a tailnet's, or isn't https, is no tailnet address.
    expect(beforeTheMove("passkey", host, "https://engine.ts.net.example.com").command).toBeNull();
    expect(beforeTheMove("passkey", host, "http://engine.tail1234.ts.net").command).toBeNull();
  });
});

describe("platformName", () => {
  it("writes the platforms as people do, and leaves others as they are", () => {
    expect(["linux", "darwin", "win32", "freebsd"].map(platformName)).toEqual(["Linux", "macOS", "Windows", "freebsd"]);
  });
});

describe("serverCounts", () => {
  it("counts what moves, images only when there are some", () => {
    expect(serverCounts({ counts: { boards: 2, tasks: 1, devices: 3, machines: 1, images: 0 } })).toBe(
      "2 boards, 1 task, 3 devices, 1 machine",
    );
    expect(serverCounts({ counts: { boards: 1, tasks: 0, devices: 0, machines: 0, images: 2343 } })).toContain(
      "2,343 images",
    );
  });
});

describe("a move under way", () => {
  const at = (stage: ServerMoveView["stage"], readOnly = false) => ({ stage, readOnly, progress: null, to: "engine" });
  const MB = 1024 * 1024;

  it("says on the page what it is, and that the boards are read-only only while they are", () => {
    expect(moveHeadline(at("allowing"))).toEqual({
      title: "Moving Cortex to engine",
      line: "Waiting for you to allow it on engine.",
    });
    const images = { done: 120, total: 2_343, bytes: 12 * MB, totalBytes: 257 * MB };
    expect(moveHeadline({ ...at("images"), progress: images }).line).toBe(
      "Copying images, 120 of 2,343 (12.0 MB of 257.0 MB). You can keep working.",
    );
    const rest = { done: 1, total: 5, bytes: 4 * MB, totalBytes: 50 * MB };
    expect(moveHeadline({ ...at("copying", true), progress: rest }).line).toBe(
      "Copying the databases and what is new, 1 of 5 (4.0 MB of 50.0 MB). Boards are read-only while the rest is copied.",
    );
    expect(moveHeadline(at("building", true)).line).toContain("Your boards are read-only until it's done.");
    // The new host can go quiet in either part.
    expect(moveHeadline(at("waiting")).line).toContain("You can keep working.");
    expect(moveHeadline(at("waiting", true)).line).toContain("Your boards are read-only until it's done.");
    expect(moveHeadline(at("verifying")).title).toBe("Cortex runs on engine now");
    expect(moveHeadline(at("failed")).title).toBe("The move to engine didn't finish");
  });

  it("says it is on hold for work here, with the boards open", () => {
    const { title, line } = moveHeadline(at("on-hold"));
    expect(title).toBe("The move to engine is on hold");
    expect(line).toContain("Your boards stay open");
  });

  it("says where it stands", () => {
    expect(stageLine(at("allowing"))).toBe("Waiting for you to allow it on engine");
    expect(stageLine(at("images"))).toBe("Copying images");
    expect(stageLine(at("verifying"))).toContain("finish or roll back");
  });

  it("lists what is still to check before finishing", () => {
    const runners = [
      { id: "m-engine", name: "engine", state: "moved" as const, why: null, connected: true },
      { id: "m-laptop", name: "laptop", state: "unreached" as const, why: null, connected: false },
    ];
    expect(verifyProblems({ runners, ownerSignedIn: false })).toEqual([
      "laptop hasn't connected to the new host yet.",
      "You haven't signed in on the new host yet.",
    ]);
    expect(verifyProblems({ runners: runners.slice(0, 1), ownerSignedIn: true })).toEqual([]);
    const two = [...runners, { id: "m-pi", name: "pi", state: "moved" as const, why: null, connected: false }];
    expect(verifyProblems({ runners: two, ownerSignedIn: true })).toEqual([
      "laptop and pi haven't connected to the new host yet.",
    ]);
  });
});

describe("runnerLine", () => {
  it("doesn't name an unreached machine twice, and puts a refusal's reason after what happened", () => {
    expect(runnerLine({ state: "unreached", why: "pi isn't connected.", connected: false })).toBe("wasn't connected");
    expect(runnerLine({ state: "refused", why: "Its version can't follow a move: update it", connected: false })).toBe(
      "didn't take the new address: its version can't follow a move: update it",
    );
    expect(runnerLine({ state: "moved", why: null, connected: true })).toBe("connected there");
    expect(runnerLine({ state: "moved", why: null, connected: false })).toBe("took the new address, not connected yet");
  });
});
