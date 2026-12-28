import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIX_COMMAND_OPERATION,
  FIX_WITH_AGENT_OPERATION,
  MachineFixesResponse,
  type MachineFixProgress,
  type MachineFixResult,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { signInBrowser } from "../../test/signIn.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import { fixError } from "./fixes.ts";
import { defineOperation } from "../runner/operations.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/**
 * A machine whose login shell is a script: it records each line it is asked to run, "installs" tmux when Homebrew is
 * asked for it, and answers the check for tmux by whether that happened. Nothing real is installed.
 */
async function setup(os: { pm: string; id: string } = { pm: "brew", id: "macos" }) {
  const dir = mkdtempSync(join(tmpdir(), "fixes-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "ran.log");
  const mark = join(dir, "tmux-installed");
  const shell = join(dir, "shell.sh");
  writeFileSync(
    shell,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$2" >> '${log}'`,
      'case "$2" in',
      `  *"command -v tmux"*) test -f '${mark}' ;;`,
      `  *"brew install tmux"*) echo '==> Installing tmux'; touch '${mark}' ;;`,
      "  *) exit 3 ;;",
      "esac",
    ].join("\n"),
  );
  chmodSync(shell, 0o755);
  const pair = await createBoardAndRunner({
    runner: {
      runnerHost: {
        readiness: {
          shell,
          // The card's check: tmux as the fake shell has it, the OS, and sudo asking for a password.
          run: (script) =>
            Promise.resolve({
              code: 0,
              stdout: script.includes("sudo -n")
                ? "sudo=asks\n"
                : `tmux=${existsSync(mark) ? "yes" : "no"}\nos.id=${os.id}\nos.name=${os.id}\npm=${os.pm}\nchecked\n`,
              stderr: "",
            }),
        },
      },
    },
  });
  cleanups.push(pair.stop);
  const { board, machine } = pair;
  const fixes = async (): Promise<MachineFixProgress[]> =>
    MachineFixesResponse.parse(await (await board.request(`/api/fleet/${machine.id}/fixes`)).json()).fixes;
  // Starting and stopping a fix change the Fleet: the owner's, from a browser.
  const owner = await signInBrowser(board);
  const start = (body: unknown) => owner.request(`/api/fleet/${machine.id}/fixes`, { method: "POST", json: body });
  const tmux = () =>
    board.integrations.fleet
      .list()
      .machines.find((m) => m.id === machine.id)
      ?.readiness?.find((i) => i.id === "tmux");
  return { ...pair, log, fixes, start, tmux, owner };
}

describe.skipIf(process.platform === "win32")("fixing a machine's prerequisites from the board", () => {
  it(
    "runs an allow-listed fix by its id in the login shell, then checks again",
    async () => {
      const { machine, start, fixes, log, tmux, board } = await setup();
      expect(board.integrations.fleet.list().machines.find((m) => m.id === machine.id)?.fixes).toEqual({
        sudo: "asks",
      });
      expect(tmux()?.state).toBe("missing");

      const res = await start({ fix: "install-tmux", mode: "command" });
      expect(res.status).toBe(202);
      await vi.waitFor(async () => expect((await fixes())[0]?.state).toBe("done"), { timeout: 15_000 });
      const [done] = await fixes();
      expect(done).toMatchObject({ fix: "install-tmux", mode: "command", verified: true, error: null });
      expect(done?.output).toContain("Installing tmux");
      // The command came from the machine's own table, and the check ran after it.
      const ran = readFileSync(log, "utf8");
      expect(ran).toMatch(/brew install tmux/);
      expect(ran.indexOf("brew install tmux")).toBeLessThan(ran.indexOf("command -v tmux"));
      // The machine forgot its checks, so the card's row reads the new answer.
      expect(tmux()?.state).toBe("ok");
    },
    PROCESS_TEST_TIMEOUT,
  );

  it("refuses a fix id it doesn't know, and one whose command needs sudo there, before sending anything", async () => {
    const { start, net, fixes } = await setup({ pm: "apt", id: "ubuntu" });
    net.sent.length = 0;
    expect((await start({ fix: "rm-rf", mode: "command" })).status).toBe(400);
    const sudo = await start({ fix: "install-tmux", mode: "command" });
    expect(sudo.status).toBe(409);
    expect(await sudo.text()).toContain("run it yourself");
    expect(net.sent.filter((r) => r.path === "/fleet/jobs")).toEqual([]);
    expect(await fixes()).toEqual([]);
  });

  it("doesn't offer Fix with agent where Claude Code isn't logged in", async () => {
    const { start } = await setup({ pm: "apt", id: "ubuntu" });
    const res = await start({ fix: "install-tmux", mode: "agent" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Claude Code isn't logged in on engine");
  });
});

/**
 * A machine whose fix operations are stand-ins: Fix of codex fails with npm's EACCES (or waits to be stopped), and
 * Fix with agent records what the board sent it. Claude Code is logged in there and sudo asks for a password.
 */
async function withStandIns(command: "fails" | "waits" | "unverified") {
  const agentArgs: unknown[] = [];
  const pair = await createBoardAndRunner({
    runner: {
      runnerHost: {
        logins: {
          find: (cmd) => (cmd === "claude" ? "/fake/claude" : null),
          run: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
        },
        readiness: {
          // A Linux machine wherever the tests run: on Windows the check reports Windows, where no Fix is offered.
          platform: "linux",
          run: (script) =>
            Promise.resolve({
              code: 0,
              stdout: script.includes("sudo -n") ? "sudo=asks\n" : "cli.codex=no\nos.id=ubuntu\npm=apt-get\nchecked\n",
              stderr: "",
            }),
        },
        operations: [
          defineOperation({
            spec: FIX_COMMAND_OPERATION,
            run: ({ signal }) =>
              command === "waits"
                ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped"))))
                : command === "unverified"
                  ? Promise.resolve({ ok: true, exitCode: 0, output: "added 1 package", verified: false })
                  : Promise.resolve({
                      ok: false,
                      exitCode: 243,
                      output: "npm error code EACCES",
                      verified: false,
                    } satisfies MachineFixResult),
          }),
          defineOperation({
            spec: FIX_WITH_AGENT_OPERATION,
            run: ({ args }) => {
              agentArgs.push(args);
              return Promise.resolve({ ok: false, exitCode: 0, output: "Needs root.", verified: false });
            },
          }),
        ],
      },
    },
  });
  cleanups.push(pair.stop);
  const { board, machine } = pair;
  const fixes = async (): Promise<MachineFixProgress[]> =>
    MachineFixesResponse.parse(await (await board.request(`/api/fleet/${machine.id}/fixes`)).json()).fixes;
  // Starting and stopping a fix change the Fleet: the owner's, from a browser.
  const owner = await signInBrowser(board);
  const start = (body: unknown) => owner.request(`/api/fleet/${machine.id}/fixes`, { method: "POST", json: body });
  return { ...pair, agentArgs, fixes, start, owner };
}

describe("repairing T3 Code's Antigravity skill links from the board", () => {
  it("shows the broken links as a check, and Repair deletes the IntxLNK placeholder on the machine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3-links-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const t3Home = join(dir, "t3");
    const userHome = join(dir, "home");
    // The link's target exists, so T3 Code would link it: a Cygwin placeholder in its place blocks that.
    mkdirSync(join(userHome, ".gemini", "config", "skills"), { recursive: true });
    const profile = join(t3Home, "userdata", "providers", "antigravity", "abcdef0123456789");
    mkdirSync(join(profile, "config"), { recursive: true });
    const placeholder = join(profile, "config", "skills");
    writeFileSync(placeholder, Buffer.concat([Buffer.from("IntxLNK\x01", "latin1"), Buffer.from("C:/x", "utf16le")]));
    const pair = await createBoardAndRunner({
      runnerT3Home: t3Home,
      runnerUserHome: userHome,
      runner: {
        runnerHost: {
          readiness: {
            platform: "linux",
            run: (script) =>
              Promise.resolve({
                code: 0,
                stdout: script.includes("sudo -n") ? "sudo=asks\n" : "tmux=yes\nos.id=ubuntu\npm=apt-get\nchecked\n",
                stderr: "",
              }),
          },
        },
      },
    });
    cleanups.push(pair.stop);
    const { board, machine } = pair;
    const owner = await signInBrowser(board);
    const start = (body: unknown) => owner.request(`/api/fleet/${machine.id}/fixes`, { method: "POST", json: body });
    const links = () =>
      board.integrations.fleet
        .list()
        .machines.find((m) => m.id === machine.id)
        ?.readiness?.find((i) => i.id === "t3:antigravity-links");
    expect(links()).toMatchObject({
      group: "t3",
      state: "failing",
      detail: expect.stringContaining("T3 Code's Antigravity skill links are broken"),
    });

    // Nothing for an agent to do: it is the runner's own code, not a command.
    expect((await start({ fix: "repair-t3-antigravity-links", mode: "agent" })).status).toBe(409);
    expect((await start({ fix: "repair-t3-antigravity-links", mode: "command" })).status).toBe(202);
    const fixes = async () =>
      MachineFixesResponse.parse(await (await board.request(`/api/fleet/${machine.id}/fixes`)).json()).fixes;
    await vi.waitFor(async () => expect((await fixes())[0]?.state).toBe("done"), { timeout: 10_000 });
    expect((await fixes())[0]).toMatchObject({ verified: true, output: expect.stringContaining("Deleted") });
    expect(existsSync(placeholder)).toBe(false);
    // Read again as the fix ended: the row passes at once.
    expect(links()?.state).toBe("ok");
  });
});

describe("a fix's error", () => {
  it("says to update a runner too old to know the fix", () => {
    const refused = new Error(`The operation "fix-command" can't take those arguments: Invalid option`);
    expect(fixError(refused, "engine", "install-antigravity")).toBe(
      "engine's runner can't install Antigravity yet; update it",
    );
    expect(fixError(new Error("It timed out"), "engine", "install-antigravity")).toBe("It timed out");
  });
});

describe("following a fix on the board", () => {
  it("starts none on a machine that waits for Cortex to update itself, and does once it is let go", async () => {
    const { board, start, fixes, net } = await withStandIns("waits");
    const held = vi.spyOn(board.services.fleet, "heldForUpdate").mockReturnValue(true);
    net.sent.length = 0;
    const refused = await start({ fix: "install-codex", mode: "command" });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("starts nothing new until Cortex has updated itself");
    expect(net.sent.filter((r) => r.path === "/fleet/jobs")).toEqual([]);
    expect(await fixes()).toEqual([]);
    held.mockReturnValue(false);
    expect((await start({ fix: "install-codex", mode: "command" })).status).toBe(202);
  });

  it("stops a fix still running, cancelling its job on the machine", async () => {
    const { machine, owner, start, fixes, net } = await withStandIns("waits");
    expect((await start({ fix: "install-codex", mode: "command" })).status).toBe(202);
    await vi.waitFor(async () => expect((await fixes())[0]?.state).toBe("running"), { timeout: 10_000 });
    await vi.waitFor(() => expect(net.sent.some((r) => r.path === "/fleet/jobs" && r.method === "POST")).toBe(true));
    const res = await owner.request(`/api/fleet/${machine.id}/fixes/install-codex`, { method: "DELETE" });
    expect(res.status).toBe(204);
    await vi.waitFor(async () => expect(await fixes()).toEqual([]), { timeout: 15_000 });
    expect(net.sent.some((r) => r.method === "DELETE" && r.path.startsWith("/fleet/jobs/operation-"))).toBe(true);
  });

  it("offers the agent once Fix has failed, tells it what Fix printed, and keeps offering it after the agent fails", async () => {
    const { start, fixes, agentArgs } = await withStandIns("fails");
    // npm needs no sudo, so Fix is what is offered first, and the agent isn't.
    expect((await start({ fix: "install-codex", mode: "agent" })).status).toBe(409);

    expect((await start({ fix: "install-codex", mode: "command" })).status).toBe(202);
    await vi.waitFor(async () => expect((await fixes())[0]?.state).toBe("failed"), { timeout: 10_000 });
    expect((await fixes())[0]).toMatchObject({ commandFailed: true, error: "It exited 243" });

    expect((await start({ fix: "install-codex", mode: "agent" })).status).toBe(202);
    await vi.waitFor(() => expect(agentArgs).toHaveLength(1), { timeout: 10_000 });
    expect(agentArgs[0]).toMatchObject({
      fix: "install-codex",
      machineName: "engine",
      failedOutput: "npm error code EACCES",
    });
    await vi.waitFor(async () => expect((await fixes())[0]).toMatchObject({ mode: "agent", state: "failed" }), {
      timeout: 10_000,
    });

    // The agent failing doesn't take back the offer, nor what the next try is told.
    expect((await fixes())[0]?.commandFailed).toBe(true);
    expect((await start({ fix: "install-codex", mode: "agent" })).status).toBe(202);
    await vi.waitFor(() => expect(agentArgs).toHaveLength(2), { timeout: 10_000 });
    expect(agentArgs[1]).toMatchObject({ failedOutput: "npm error code EACCES" });
  });

  it("counts a Fix that exits 0 with its check still failing as failed, and offers the agent", async () => {
    const { start, fixes } = await withStandIns("unverified");
    expect((await start({ fix: "install-codex", mode: "command" })).status).toBe(202);
    await vi.waitFor(async () => expect((await fixes())[0]?.state).toBe("failed"), { timeout: 10_000 });
    expect((await fixes())[0]).toMatchObject({ commandFailed: true, error: "It ended, but the check still fails" });
    expect((await start({ fix: "install-codex", mode: "agent" })).status).toBe(202);
  });

  it("forgets a failed Fix once its result is dismissed, as the card does", async () => {
    const { machine, owner, start, fixes } = await withStandIns("fails");
    expect((await start({ fix: "install-codex", mode: "command" })).status).toBe(202);
    await vi.waitFor(async () => expect((await fixes())[0]?.state).toBe("failed"), { timeout: 10_000 });
    await owner.request(`/api/fleet/${machine.id}/fixes/install-codex`, { method: "DELETE" });
    expect(await fixes()).toEqual([]);
    expect((await start({ fix: "install-codex", mode: "agent" })).status).toBe(409);
  });
});
