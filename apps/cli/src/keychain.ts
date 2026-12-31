import { spawn } from "node:child_process";
import { BRAND } from "@repo/contracts";

// The system's keychain, through the tool that comes with it: `secret-tool` (libsecret) on Linux, `security` on macOS.
// Windows has none that reads a secret back, so the key is in a file only the user can read there (profiles.ts).

export interface Keychain {
  /** False when it didn't take it: locked, no keychain service, or nobody answered its window. */
  store(account: string, secret: string): Promise<boolean>;
  read(account: string): Promise<string | null>;
  remove(account: string): Promise<void>;
}

const SERVICE = `${BRAND.id}-cli`;
/** A locked keychain asks for its password in a window: long enough to type it. */
const ANSWER_WITHIN_MS = 60_000;

interface Ran {
  code: number | null;
  out: string;
}

/** Runs a tool with `input` on its standard input, so that no secret is among its arguments, where others can read it. */
export type RunTool = (command: string, args: readonly string[], input?: string) => Promise<Ran>;

const runTool: RunTool = (command, args, input = "") =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], timeout: ANSWER_WITHIN_MS });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    child.on("error", () => resolve({ code: null, out: "" }));
    child.on("close", (code) => resolve({ code, out }));
    // One that ended before it read everything has said so with its exit code.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

const secretTool = (run: RunTool): Keychain => {
  const which = (account: string) => ["service", SERVICE, "account", account];
  return {
    store: async (account, secret) =>
      (await run("secret-tool", ["store", "--label", `${BRAND.name} command line`, ...which(account)], secret)).code ===
      0,
    read: async (account) => (await run("secret-tool", ["lookup", ...which(account)])).out.trim() || null,
    remove: async (account) => {
      await run("secret-tool", ["clear", ...which(account)]);
    },
  };
};

const macKeychain = (run: RunTool): Keychain => {
  // `security -i` reads commands from its input, and ends with 0 whatever came of them: reading it back tells.
  const quoted = (text: string) => `"${text.replaceAll(/["\\]/g, "\\$&")}"`;
  const read = async (account: string) => {
    const { code, out } = await run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"]);
    return code === 0 ? out.trim() || null : null;
  };
  return {
    async store(account, secret) {
      await run(
        "security",
        ["-i"],
        `add-generic-password -U -s ${quoted(SERVICE)} -a ${quoted(account)} -w ${quoted(secret)}\n`,
      );
      return (await read(account)) === secret;
    },
    read,
    remove: async (account) => {
      await run("security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
    },
  };
};

/** This computer's keychain; null where there is none, or nobody at a screen to unlock it. */
export function systemKeychain(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  run: RunTool = runTool,
): Keychain | null {
  if (platform === "darwin") return macKeychain(run);
  if (platform !== "linux") return null;
  // A server without a screen has no window to unlock it in, and often no keychain service: asking would only hang.
  return env.DISPLAY || env.WAYLAND_DISPLAY ? secretTool(run) : null;
}
