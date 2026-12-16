import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrateCommand, type MigrateDeps } from "./migrateCli.ts";
import { stopServers } from "./test/boards.ts";
import { computer, cortex, ownerBrowser, seed } from "./test/moves.ts";

// `<id>-server migrate` against a real board server and Cortex, the owner's yes given in a browser on another device.

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await stopServers();
  vi.restoreAllMocks();
});

function deps(boardHome: string, ask: MigrateDeps["ask"]) {
  const lines: string[] = [];
  const given: MigrateDeps = {
    out: (line) => lines.push(line),
    ask,
    boardHome,
    fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
  };
  return { lines, given };
}

describe("migrate", () => {
  it("shows what moves, asks, and takes the address a browser elsewhere ended on", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const browser = await ownerBrowser(cloud);
    let allowUrl = "";
    const questions: string[] = [];
    const { lines, given } = deps(home.config.homeDir, async (question) => {
      questions.push(question);
      if (question.includes("Go ahead")) return "y";
      // The owner allows it on another device, whose browser can't open this computer's address: pasted here.
      allowUrl = lines.find((line) => line.includes("/auth/move?"))!.trim();
      const fields = Object.fromEntries(new URL(allowUrl).searchParams);
      const answer = await browser.request("/auth/move", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...fields, decision: "allow" }).toString(),
      });
      return answer.headers.get("location")!;
    });

    const code = await runMigrateCommand([cloud.server.url], given);
    expect(lines.join("\n")).toContain("App: github.com/acme/app, with ");
    expect(code).toBe(0);
    expect(questions[0]).toContain("Go ahead?");
    expect(allowUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/move\?/);
    expect(lines).toContain("The board is on Cortex");
    expect(lines.some((line) => line.includes("migrate remove-old"))).toBe(true);
    expect((await home.list()).map((b) => b.state)).toEqual(["archived"]);
    expect(cloud.host.list()).toHaveLength(2);

    const status = deps(home.config.homeDir, null);
    expect(await runMigrateCommand(["status"], status.given)).toBe(0);
    expect(status.lines[0]).toBe("The board is on Cortex");

    // Deleting the old copies is asked about, and with nobody to ask only --yes does it.
    const unasked = deps(home.config.homeDir, null);
    expect(await runMigrateCommand(["remove-old"], unasked.given)).toBe(1);
    expect(unasked.lines.join("\n")).toContain("add --yes");
    expect(await home.list()).toHaveLength(1);
    const sure = deps(home.config.homeDir, null);
    expect(await runMigrateCommand(["remove-old", "--yes"], sure.given)).toBe(0);
    expect(sure.lines).toContain("The old copies are deleted.");
  });

  it("changes nothing when the owner says no", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    await seed(home);
    const { lines, given } = deps(home.config.homeDir, async () => "n");
    expect(await runMigrateCommand([cloud.server.url], given)).toBe(1);
    expect(lines.at(-1)).toBe("Nothing was changed.");
    expect((await home.list()).map((b) => b.state)).toEqual(["open"]);
  });

  it("needs --yes where there is no terminal to ask at", async () => {
    const [home, cloud] = await Promise.all([computer(), cortex()]);
    const { lines, given } = deps(home.config.homeDir, null);
    expect(await runMigrateCommand([cloud.server.url], given)).toBe(1);
    expect(lines.join("\n")).toContain("add --yes");
  });

  it("says to start the board server when none runs", async () => {
    const { lines, given } = deps(mkdtempSync(join(tmpdir(), "no-board-")), null);
    expect(await runMigrateCommand(["status"], given)).toBe(1);
    expect(lines[0]).toMatch(/^No board server runs on /);
  });
});
