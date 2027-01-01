import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineFixesResponse, type MachineFixProgress } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { signInBrowser } from "../../test/signIn.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";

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
