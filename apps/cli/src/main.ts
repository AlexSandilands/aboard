#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { homedir, hostname } from "node:os";
import { BRAND, brandEnv, DEFAULT_CORTEX_PORT, DEFAULT_RUNNER_PORT } from "@repo/contracts";
import { EXIT, type Cli } from "./cli.ts";
import { systemKeychain } from "./keychain.ts";
import { run } from "./run.ts";

// `<id>`, the command line (docs/features/cli.md).

const { env, platform } = process;

/** Starts a program that outlives this one. */
const launch = (command: string, args: readonly string[]): Promise<boolean> =>
  new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });

/** Whether a page opened here is seen by whoever types: not over SSH, nor on a Linux without a screen. */
const hasScreen = (): boolean =>
  !env.SSH_CONNECTION && !env.SSH_TTY && (platform !== "linux" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY));

async function browse(url: string): Promise<boolean> {
  if (!hasScreen()) return false;
  if (platform === "darwin") return launch("open", [url]);
  // Not `cmd /c start`, which reads the address as part of a command.
  if (platform === "win32") return launch("rundll32", ["url.dll,FileProtocolHandler", url]);
  return launch("xdg-open", [url]);
}

const gitOrigin = (folder: string): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", folder, "remote", "get-url", "origin"],
      { timeout: 10_000, windowsHide: true },
      (error, out) => resolve(error ? null : out.trim() || null),
    );
  });

async function stdin(): Promise<string> {
  let text = "";
  for await (const part of process.stdin.setEncoding("utf8")) text += part as string;
  return text;
}

const interrupt = new AbortController();
process.on("SIGINT", () => {
  // The second one doesn't wait for anything to be taken back.
  if (interrupt.signal.aborted) process.exit(EXIT.interrupted);
  interrupt.abort();
});
// `<id> logs | head`: whoever read this has seen enough.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(EXIT.done);
  throw error;
});

const cli: Cli = {
  env,
  platform,
  cwd: process.cwd(),
  home: homedir(),
  computer: hostname().split(".")[0]!.slice(0, 60) || "a computer",
  out: (text) => void process.stdout.write(`${text}\n`),
  say: (text) => void process.stderr.write(`${text}\n`),
  tty: process.stdin.isTTY && process.stderr.isTTY,
  stdin,
  fetch,
  interrupted: interrupt.signal,
  browse,
  launch,
  gitOrigin,
  keychain: systemKeychain(platform, env),
  localCortex: `http://127.0.0.1:${DEFAULT_CORTEX_PORT}`,
  localRunner: env[brandEnv("RUNNER_URL")]?.trim() || `http://127.0.0.1:${DEFAULT_RUNNER_PORT}`,
  patienceMs: 60_000,
  retryMs: 3_000,
};

try {
  process.exitCode = await run(cli, process.argv.slice(2));
} catch (error) {
  // Ours, not the user's: what went wrong in the program, with where.
  cli.say(
    `${BRAND.name}'s command line failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
  process.exitCode = EXIT.failed;
}
