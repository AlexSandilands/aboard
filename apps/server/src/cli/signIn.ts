import { existsSync } from "node:fs";
import { join } from "node:path";
import { BRAND, PASSKEY_NEW_PATH, brandEnv } from "@repo/contracts";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { openServerStore } from "../boards/store.ts";
import { defaultHomeDir } from "../config.ts";
import { recordedPublicUrl } from "../serverFile.ts";
import { SETUP_CODE_MS, createPasskeysService } from "../services/access/passkeys.ts";

// `<id>-server sign-in setup`: a one-time link that adds a passkey to a Cortex that signs in with them
// (docs/features/cortex.md#passkeys, ADR 0041). It writes the server's database directly, so making one takes a shell
// on the server's computer, and no request can: the first passkey, or the way back in when every passkey is lost.

export const SIGN_IN_USAGE = `Usage:
  ${BRAND.id}-server sign-in setup        print a one-time link that adds a passkey (${brandEnv("HOME")}: the server's data folder)`;

/** Runs a `sign-in` command on the Cortex's data folder and returns the exit code. */
export function runSignInCommand(
  args: readonly string[],
  { env = process.env, out = console.log }: { env?: NodeJS.ProcessEnv; out?: (line: string) => void } = {},
): number {
  if (args.length !== 1 || args[0] !== "setup") {
    out(SIGN_IN_USAGE);
    return 2;
  }
  const homeDir = env[brandEnv("HOME")] || defaultHomeDir("cortex");
  const path = join(homeDir, SERVER_DB_FILE);
  // Not made here: a link for a folder no server reads would add nothing.
  if (!existsSync(path)) {
    out(
      `No server has run on ${homeDir}. Start it first, or set ${brandEnv("HOME")} to the folder it keeps its data in.`,
    );
    return 1;
  }
  const store = openServerStore(path);
  let code: string;
  try {
    code = createPasskeysService({ server: store, now: () => new Date() }, { rpName: BRAND.name }).issueSetupCode();
  } finally {
    store.close();
  }
  // After `#`, which a browser never sends: the code stays out of every log between it and the server.
  const link = `${PASSKEY_NEW_PATH}#code=${code}`;
  const publicUrl = recordedPublicUrl(homeDir);
  out(publicUrl ? `${publicUrl}${link}` : `<the board's address>${link}`);
  out("");
  out(
    `It adds one passkey, within ${SETUP_CODE_MS / 60_000} minutes, and replaces any link printed before. Open it ` +
      "yourself, on the device that is to hold the passkey: whoever opens it first can sign in as the owner.",
  );
  if (!publicUrl) out("The server hasn't said its address yet: start it, or put its address in front of the path.");
  return 0;
}
