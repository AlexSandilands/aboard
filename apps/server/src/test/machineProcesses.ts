import { AGENT_HARNESSES, LAUNCHABLE_HARNESSES } from "@repo/contracts";
import type { ProcessAnswer } from "../fleet/runner/detachedSessions.ts";

const ALL_FOUND = ["tmux", ...LAUNCHABLE_HARNESSES.map((h) => AGENT_HARNESSES[h].cli)]
  .map((c) => `${c}\t/usr/bin/${c}`)
  .join("\n");

/** The machine's processes: a login shell that finds `found`, and tmux with no session until one starts. */
export function machineProcesses(found = ALL_FOUND) {
  const ran: Array<{ file: string; args: readonly string[] }> = [];
  const sessions = new Map<string, "running" | "ended">();
  const run = (file: string, args: readonly string[]): Promise<ProcessAnswer> => {
    ran.push({ file, args });
    const ok = (stdout = ""): Promise<ProcessAnswer> => Promise.resolve({ code: 0, stdout, stderr: "" });
    if (file === "sh") return ok(found);
    const tmux = file === "systemd-run" ? args.slice(args.indexOf("/usr/bin/tmux") + 1) : args;
    const name = (target: string | undefined) => target?.replace(/^=/, "") ?? "";
    switch (tmux[0]) {
      case "has-session":
        return sessions.has(name(tmux[2])) ? ok() : Promise.resolve({ code: 1, stdout: "", stderr: "no session" });
      case "show-options":
        return ok(sessions.get(name(tmux[3])) === "ended" ? "1\n" : "");
      case "kill-session":
        sessions.delete(name(tmux[2]));
        return ok();
      case "new-session":
        sessions.set(tmux[tmux.indexOf("-s") + 1]!, "running");
        return ok();
      default:
        return ok();
    }
  };
  return { ran, sessions, run };
}

/** The starts of a tmux session among what the machine ran. */
export const startedSessions = (ran: ReadonlyArray<{ file: string; args: readonly string[] }>) =>
  ran.filter((r) => r.args.includes("new-session"));
