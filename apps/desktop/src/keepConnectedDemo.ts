import { SERVER_LAUNCHER_NAME, type KeepConnectedReply } from "@repo/contracts";
import type { KeepConnectedDeps, KeepConnectedQuestion } from "./keepConnected.ts";

type Trouble = "busy" | "bringing" | "fails" | "stopped" | "until-logout" | "refused" | "elsewhere" | "asks";

/**
 * The switch in a sandbox shell, which has no service and may not touch this computer's: the real switch over a computer
 * that is made up, so its page can be tried (docs/features/desktop.md#when-the-app-is-closed). `asked` lists what goes
 * otherwise than well: `busy` never finishes its two tasks, `bringing` never the boards it brings in, `stopped` fails and
 * leaves no server running, `asks` shows the app's dialog, which it otherwise takes as read.
 */
export function keepConnectedDemo(
  asked: string,
  ask: (question: KeepConnectedQuestion) => Promise<boolean>,
): KeepConnectedDeps {
  const words = new Set(asked.split(",").map((word) => word.trim()));
  const has = (trouble: Trouble) => words.has(trouble);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let on = false;
  let looks = 0;
  const reply = async (args: string[], signal?: AbortSignal): Promise<KeepConnectedReply> => {
    const [command] = args;
    if (command === "can-on" && has("refused")) {
      return {
        ok: false,
        why:
          "This computer has a background service already, for another folder (/srv/agents/runner), so it would be another " +
          `machine. To use the switch, remove it first: ${SERVER_LAUNCHER_NAME} service uninstall`,
      };
    }
    if (command === "fetch") {
      await Promise.race([sleep(3000), new Promise((resolve) => signal?.addEventListener("abort", resolve))]);
      looks = 0;
      return { ok: true, launcher: "demo" };
    }
    if (command === "on" || command === "off") {
      await sleep(3000);
      if (has("fails") || has("stopped"))
        return { ok: false, why: "The background service was started but isn't answering." };
      on = command === "on";
    }
    return { ok: true };
  };
  return {
    offered: true,
    part: () => (has("elsewhere") ? "runner" : "cortex"),
    serviceOn: () => on,
    unavailable: () => null,
    untilLogout: process.platform === "darwin",
    lingerCommand: () => (has("until-logout") ? "sudo loginctl enable-linger you" : null),
    version: "1.0.0",
    ask: (question) => (has("asks") ? ask(question) : Promise.resolve(true)),
    command: async (_part, args, signal) => ({ output: JSON.stringify(await reply(args, signal)) }),
    hold: async () => (has("busy") || looks++ < 2 ? { work: 2, agents: 2 } : { work: 0, agents: 0 }),
    cortexBusy: async () => ({
      work: 0,
      busy: has("bringing")
        ? { why: "Boards are being brought in. Wait until that has finished.", passes: true }
        : null,
    }),
    release: async () => {},
    exclusively: (work) => work(),
    stop: async () => {},
    start: async () => (has("stopped") ? "Port 4319 is in use." : null),
    onFailed: () => {},
    sleep,
    now: Date.now,
  };
}
