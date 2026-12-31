import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandEnv } from "@repo/contracts";
import type { Cli } from "./cli.ts";
import type { Keychain } from "./keychain.ts";
import { run } from "./run.ts";

// A command line on a computer of a test's own: nothing of the developer's is read, started or opened.

/** An address nothing answers at. */
const NOBODY = "http://127.0.0.1:9";

export interface TestCli {
  cli: Cli;
  /** The folder its profiles are in. */
  home: string;
  /** Runs it, and gives what it printed. */
  type: (...argv: string[]) => Promise<{ exit: number; out: string; said: string }>;
  /** The addresses it opened in a browser. */
  opened: string[];
  interrupt: () => void;
}

export const memoryKeychain = (): Keychain & { held: Map<string, string> } => {
  const held = new Map<string, string>();
  return {
    held,
    store: async (account, secret) => Boolean(held.set(account, secret)),
    read: async (account) => held.get(account) ?? null,
    remove: async (account) => void held.delete(account),
  };
};

export function testCli(own: Partial<Cli> = {}): TestCli {
  const home = mkdtempSync(join(tmpdir(), "cli-"));
  homes.push(home);
  const opened: string[] = [];
  const interrupter = new AbortController();
  const cli: Cli = {
    env: { [brandEnv("CLI_HOME")]: home },
    platform: process.platform,
    cwd: home,
    home,
    computer: "laptop",
    out: () => {},
    say: () => {},
    tty: false,
    stdin: async () => "",
    fetch,
    interrupted: interrupter.signal,
    browse: async (url) => Boolean(opened.push(url)),
    launch: async () => false,
    gitOrigin: async () => null,
    keychain: null,
    localCortex: NOBODY,
    localRunner: NOBODY,
    patienceMs: 200,
    retryMs: 10,
    ...own,
  };
  return {
    cli,
    home,
    opened,
    interrupt: () => interrupter.abort(),
    async type(...argv) {
      const [out, said]: [string[], string[]] = [[], []];
      const exit = await run(
        { ...cli, out: (text) => void out.push(text), say: (text) => (said.push(text), cli.say(text)) },
        argv,
      );
      return { exit, out: out.join("\n"), said: said.join("\n") };
    },
  };
}

const homes: string[] = [];
export const removeHomes = (): void => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
};
