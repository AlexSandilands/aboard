// POSIX paths whatever the host: the service exists only on Linux and macOS, and tests build them anywhere.
import { join } from "node:path/posix";
import { BRAND, LAUNCHD_LABEL, SYSTEMD_UNIT } from "@repo/contracts";

// The runner's background service: what gets written where, for each OS (docs/features/fleet.md#the-service).
// Pure, so tests can check the files without installing anything.

/**
 * How long launchd lets the service close its servers before it kills it. Its own default can be 5 seconds, which a busy
 * Cortex may not make; systemd's is 90. Shorter than what waits for the service to be gone (cli.ts, keepConnected.ts).
 */
const LAUNCHD_EXIT_SECONDS = 25;

export interface ServiceSpec {
  /** The command the service runs, `--service` included. */
  command: string[];
  /** Variables the service starts with: PATH, so the runner finds `git`, `gh` and the agent CLIs, and our own. */
  environment: Record<string, string>;
  /** Where launchd writes the runner's output; systemd sends it to the journal. */
  logFile: string;
}

export interface ServiceFile {
  path: string;
  contents: string;
}

/**
 * Quotes one word for a systemd `ExecStart=` or `Environment=` line; `%` would otherwise start a specifier. In
 * `ExecStart=` systemd also expands `$VAR`, even in quotes, so there `$` is doubled too.
 */
function systemdQuote(value: string, execStart = false): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${execStart ? escaped.replaceAll("$", "$$$$") : escaped}"`;
}

export function systemdUnit(spec: ServiceSpec, configHome: string): ServiceFile {
  const environment = Object.entries(spec.environment).map(
    ([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`,
  );
  const contents = [
    "[Unit]",
    `Description=${BRAND.name} service (runner and Cortex)`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${spec.command.map((word) => systemdQuote(word, true)).join(" ")}`,
    ...environment,
    // A crash restarts it; `service uninstall` (systemctl stop) doesn't.
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  return { path: join(configHome, "systemd", "user", SYSTEMD_UNIT), contents };
}

const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function launchdPlist(spec: ServiceSpec, userHome: string): ServiceFile {
  const strings = (values: string[]) => values.map((value) => `    <string>${xml(value)}</string>`);
  const environment = Object.entries(spec.environment).flatMap(([key, value]) => [
    `    <key>${xml(key)}</key>`,
    `    <string>${xml(value)}</string>`,
  ]);
  const contents = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xml(LAUNCHD_LABEL)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...strings(spec.command),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...environment,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    // Restarted after a crash, not after a clean exit (`service uninstall` boots it out first anyway).
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ExitTimeOut</key>",
    `  <integer>${LAUNCHD_EXIT_SECONDS}</integer>`,
    "  <key>StandardOutPath</key>",
    `  <string>${xml(spec.logFile)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xml(spec.logFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
  return { path: join(userHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`), contents };
}

/**
 * The variables a service file written here gives its service, read back: installing again over it from a shell that
 * doesn't have them would move the runner to another folder or port.
 */
export function serviceEnvironment(contents: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [, word] of contents.matchAll(/^Environment="(.*)"$/gm)) {
    const pair = word!.replaceAll("%%", "%").replaceAll(/\\(["\\])/g, "$1");
    const at = pair.indexOf("=");
    if (at > 0) environment[pair.slice(0, at)] = pair.slice(at + 1);
  }
  const plist = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(contents)?.[1] ?? "";
  for (const [, key, value] of plist.matchAll(/<key>(.*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)) {
    environment[unxml(key!)] = unxml(value!);
  }
  return environment;
}

const unxml = (value: string) =>
  value.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&");
