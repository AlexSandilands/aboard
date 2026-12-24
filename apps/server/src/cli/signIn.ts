import { existsSync } from "node:fs";
import { join } from "node:path";
import { BRAND, PASSKEY_NEW_PATH, brandEnv } from "@repo/contracts";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { openServerStore, type ServerStore } from "../boards/store.ts";
import { defaultHomeDir } from "../config.ts";
import { recordedPublicUrl } from "../serverFile.ts";
import { createDevicesService, type DevicesService } from "../services/access/devices.ts";
import { SETUP_CODE_MS, createPasskeysService } from "../services/access/passkeys.ts";

// `<id>-server sign-in setup`: a one-time link that adds a passkey to a Cortex that signs in with them
// (docs/features/cortex.md#passkeys, ADR 0041). `sign-in devices` lists where the owner is signed in, and `sign-in allow`
// lets one of them manage Cortex (ADR 0051), for when none that can is at hand. They write the server's database directly,
// so they take a shell on the server's computer, and no request can do them.

const usage = (program: string) => `Usage:
  ${program} sign-in setup        print a one-time link that adds a passkey
  ${program} sign-in devices      list where you're signed in, and which can manage Cortex
  ${program} sign-in allow <id>   let one of those devices manage Cortex

They use the server's data folder: ${brandEnv("HOME")}, or this computer's own.`;

/**
 * Runs a `sign-in` command on the Cortex's data folder and returns the exit code. `program` is how this one was called, for
 * the commands it names: the image has no `<id>-server`.
 */
export function runSignInCommand(
  args: readonly string[],
  {
    env = process.env,
    out = console.log,
    program = `${BRAND.id}-server`,
  }: { env?: NodeJS.ProcessEnv; out?: (line: string) => void; program?: string } = {},
): number {
  const [command, id] = args;
  const known =
    (args.length === 1 && (command === "setup" || command === "devices")) || (args.length === 2 && command === "allow");
  if (!known) {
    out(usage(program));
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
  try {
    if (command === "setup") return printSetupLink(store, homeDir, out);
    // Without the mark of the server's sign-in setup, which only the server can work out: after a new secret, owner or
    // address, a device from before still reads as one that can.
    const devices = createDevicesService({ server: store, now: () => new Date() });
    return command === "devices" ? listDevices(devices, program, out) : allowDevice(devices, id!, out);
  } finally {
    store.close();
  }
}

type Out = (line: string) => void;

function printSetupLink(store: ServerStore, homeDir: string, out: Out): number {
  const code = createPasskeysService({ server: store, now: () => new Date() }, { rpName: BRAND.name }).issueSetupCode();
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

const browsersOf = (devices: DevicesService) => devices.list().filter((d) => d.kind === "browser");

const when = (at: string | null) => (at ? at.slice(0, 16).replace("T", " ") + " UTC" : "never");

function listDevices(devices: DevicesService, program: string, out: Out): number {
  const browsers = browsersOf(devices);
  if (browsers.length === 0) {
    out(`You're signed in nowhere. The first browser to sign in can manage Cortex.`);
    return 0;
  }
  const asking = new Set(devices.asks().map((ask) => ask.id));
  for (const { id, name, canManage, lastUsedAt } of browsers) {
    const state = canManage ? "can manage" : asking.has(id) ? "asks to manage" : "can't manage";
    out(`${id}  ${state.padEnd(14)}  last used ${when(lastUsedAt)}  ${name}`);
  }
  out("");
  out(
    browsers.some((d) => d.canManage)
      ? `Let another one manage Cortex: ${program} sign-in allow <id>`
      : `None can manage Cortex, so the next browser to sign in can. Or: ${program} sign-in allow <id>`,
  );
  return 0;
}

function allowDevice(devices: DevicesService, id: string, out: Out): number {
  const found = browsersOf(devices).find((d) => d.id === id);
  if (!found) {
    out(`You aren't signed in on a device with the id "${id}". \`sign-in devices\` lists them.`);
    return 1;
  }
  const device = devices.setCanManage(found.id, true);
  out(`${device.name} can manage Cortex. Reload the page there if it is open.`);
  return 0;
}
