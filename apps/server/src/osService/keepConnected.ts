import { lstatSync, mkdirSync, renameSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  BRAND,
  DEFAULT_RUNNER_PORT,
  KEEP_CONNECTED_COMMAND,
  SERVER_LAUNCHER_NAME,
  SERVICE_FLAG,
  SYSTEMD_UNIT,
  ServicePart,
  brandEnv,
  compareReleaseVersions,
  isReleaseVersion,
  standaloneRunner,
  type KeepConnectedReply,
} from "@repo/contracts";
import { defaultHomeDir, serviceRunnerHome } from "../config.ts";
import { dataFolderInUse, dataIsNewer } from "../dataFolder.ts";
import { createLoginPath } from "../fleet/runner/readiness.ts";
import { messageOf } from "../integrations/util.ts";
import { installedVersion, releasesIn, type ReleaseInstall } from "../releaseInstall.ts";
import { updateFiles } from "../updates/mark.ts";
import {
  cantInstall,
  defaultDeps as serviceDeps,
  runServiceCommand,
  servicePath,
  serviceRunning,
  type ServiceDeps,
} from "./cli.ts";
import { ofInstalledService, withServiceSettings } from "./installedService.ts";

// `<id>-server keep-connected …`, which the desktop app runs from its own bundle for its switch Keep this computer connected
// when the app is closed (docs/features/desktop.md#when-the-app-is-closed, ADR 0058). The app says when each step comes, as it has
// the server that has to stop first or start again after; what a step is, and how it is undone, is here.
//
// The environment names the app's own runner (`HOME`, `PORT`) and, where Cortex is here, its Cortex: the service has to end
// up on the very same folders, as the machine's identity is in them.

export interface KeepConnectedDeps {
  service: ServiceDeps;
  /** The folders the app's server uses, and those the installed service does; the latter null when none is installed. */
  app: Folders;
  installed: Folders | null;
  /** Null when there is no release for this computer. */
  releases: ReleaseInstall | null;
  /** The version `current` is at; null for a computer without an install. Rejects when one that is there doesn't say. */
  current: () => Promise<string | null>;
  /** Points the user's command at `current`, unless something else has that name. */
  linkCommand: () => void;
  /** Whether an update of Cortex is halfway (ADR 0057). */
  updating: () => boolean;
  /** Whether a newer version than this one used the data in a folder last. */
  newer: (homeDir: string) => boolean;
  /** Whether a server has a folder now. */
  inUse: (homeDir: string) => boolean;
  /** The PATH a terminal of the user's has, where the runner finds git, gh and the agent CLIs. */
  loginPath: () => Promise<string>;
  /** Aborted when the app takes a download back. */
  signal?: AbortSignal;
}

interface Folders {
  runner: string;
  cortex: string;
  /** Where the runner listens. */
  port: string;
}

/** Why it can't be done, in words for the page. */
class Refusal extends Error {}

/** How long a server gets to let go of its folder once its service has stopped. */
const LET_GO_MS = 30_000;
const LOOK_MS = 250;

const same = (a: string, b: string): boolean => relative(a, b) === "";

const UPDATING = "Cortex is being updated. Try again once that is done.";

/** The folder of the installed service that isn't the app's: there it is another machine, or another Cortex. */
function otherFolder({ app, installed }: KeepConnectedDeps, withCortex: boolean): string | null {
  if (!installed) return null;
  if (!same(installed.runner, app.runner)) return installed.runner;
  return withCortex && !same(installed.cortex, app.cortex) ? installed.cortex : null;
}

/** Why the service can't take over from the app, or null. */
function whyNotOn(deps: KeepConnectedDeps, part: ServicePart): string | null {
  const { service, app, installed } = deps;
  if (service.platform !== "linux") return "Only Linux has a background service that the app can switch on.";
  const cant = cantInstall(service);
  if (cant) return cant;
  if (!deps.releases) return `There is no ${BRAND.name} server release for this computer's processor.`;
  if (deps.updating()) return UPDATING;
  // An old board's folder, or one that can't be told: the service would make its runner a folder of its own.
  if (!same(service.dataDir, app.runner)) {
    return `The background service can't use this computer's folder (${app.runner}): it isn't clear that it is a runner's.`;
  }
  if (!installed) return null;
  const other = otherFolder(deps, part === "cortex");
  if (other) {
    return (
      `This computer has a background service already, for another folder (${other}), so it would be another machine. ` +
      `To use the switch, remove it first: ${SERVER_LAUNCHER_NAME} service uninstall`
    );
  }
  const switches = service.switches();
  const runs = switches.cortex ? "cortex" : standaloneRunner(switches) ? "runner" : null;
  if (runs && runs !== part && serviceRunning(service)) {
    return (
      `The background service runs ${runs === "cortex" ? "a Cortex" : "a runner of its own"} on this computer, which the ` +
      `app doesn't use. Switch that off first: ${SERVER_LAUNCHER_NAME} service ${runs} off`
    );
  }
  return null;
}

/** Why the app can't take over from the service, or null. */
function whyNotOff(deps: KeepConnectedDeps): string | null {
  const { service, installed, app } = deps;
  if (deps.updating()) return UPDATING;
  const unit = service.readFile(servicePath(service));
  // Its switches would change nothing: it would still be there to start at the next login.
  if (unit !== null && !unit.includes(SERVICE_FLAG)) {
    return "The background service is from an earlier version. Update this computer first, on this page.";
  }
  const other = otherFolder(deps, service.switches().cortex);
  if (other) {
    return (
      `The background service uses another folder (${other}) than the app would, so this computer would be another machine ` +
      `without it. To end it all the same, run: ${SERVER_LAUNCHER_NAME} service uninstall`
    );
  }
  // The app asks the runner on its own port what still runs, and would take no answer for nothing.
  if (installed && installed.port !== app.port) {
    return (
      `The background service's runner listens on another port (${installed.port}) than the app looks at (${app.port}), so ` +
      `the app can't tell what runs there. To end it all the same, run: ${SERVER_LAUNCHER_NAME} service uninstall`
    );
  }
  const { runner, cortex } = installed ?? app;
  if (deps.newer(runner) || deps.newer(cortex)) {
    return "The background service has updated itself past the app, which can't open its data. Update the app first.";
  }
  return null;
}

/** Puts the release of `version` in place, unless a newer one is, and returns the launcher the service is to run. */
async function fetchRelease(deps: KeepConnectedDeps, version: string): Promise<string> {
  const { releases } = deps;
  if (!releases) throw new Refusal(`There is no ${BRAND.name} server release for this computer's processor.`);
  const current = await deps.current().catch((error: unknown) => {
    throw new Refusal(
      `The server that is installed on this computer didn't say its version (${messageOf(error)}), and it may be newer ` +
        `than the app. Run the install script again, then turn the switch on.`,
    );
  });
  // Migrations only go forward: what is installed is never moved back (as in the install script).
  if (current === null || compareReleaseVersions(current, version) < 0) {
    await releases.fetch(version, deps.signal);
    releases.pointAt(releases.nameOf(version));
  }
  deps.linkCommand();
  return join(releases.root, "current", "bin", SERVER_LAUNCHER_NAME);
}

/** Installs and starts the service with `part` in it, and waits until it answers. Leaves all as it was when it doesn't. */
async function switchOn(deps: KeepConnectedDeps, part: ServicePart, launcher: string): Promise<void> {
  const why = whyNotOn(deps, part);
  if (why) throw new Refusal(why);
  const lines: string[] = [];
  const service: ServiceDeps = {
    ...deps.service,
    // The release's own launcher: the app's program is Electron, at a path that is there only while the app runs.
    serverCommand: [launcher],
    env: { ...deps.service.env, PATH: await deps.loginPath() },
    // For linger: a desktop would show a password dialog of the system's, and the page has the command instead.
    run: (command, args) => deps.service.run(command, command === "loginctl" ? ["--no-ask-password", ...args] : args),
    out: (line) => lines.push(line),
  };
  const path = servicePath(service);
  const before = { unit: service.readFile(path), switches: service.switches(), ran: serviceRunning(service) };
  service.setSwitches({ runner: true, cortex: part === "cortex", now: [] });
  try {
    if ((await runServiceCommand(["install"], service)) === 0) return;
    // Of all it says, what went wrong: that it doesn't answer, or its last word.
    throw new Refusal(lines.find((line) => line.includes("isn't answering")) ?? lines.at(-1) ?? "It didn't start.");
  } catch (error) {
    const systemctl = (...args: string[]) => service.run("systemctl", ["--user", ...args]);
    systemctl("disable", "--now", SYSTEMD_UNIT);
    service.setSwitches(before.switches);
    if (before.unit === null) service.removeFile(path);
    else service.writeFile(path, before.unit);
    systemctl("daemon-reload");
    // With what it had switched on, which wasn't this.
    if (before.ran && before.unit !== null) {
      const again = notAgain(systemctl("enable", "--now", SYSTEMD_UNIT));
      throw again ? new Refusal(andThen(messageOf(error), again), { cause: error }) : error;
    }
    if (!(await gone(deps))) {
      throw new Refusal(andThen(messageOf(error), "The background service still uses this computer's data."), {
        cause: error,
      });
    }
    throw error;
  }
}

/** Two reasons as sentences after each other: the first may be systemd's, without a full stop. */
const andThen = (why: string, more: string): string => (more ? `${why.replace(/[.\s]+$/, "")}. ${more}` : why);

/** What to add when the service that was there didn't start again; nothing when it did. */
const notAgain = ({ status, stderr }: { status: number | null; stderr: string }): string =>
  status === 0 ? "" : `The background service didn't start again either: ${stderr.trim() || "systemd didn't say why"}`;

/** Waits until the service has ended and no server has the app's folders. */
async function gone(deps: KeepConnectedDeps): Promise<boolean> {
  const { service, app } = deps;
  for (let waited = 0; ; waited += LOOK_MS) {
    if (!serviceRunning(service) && !deps.inUse(app.runner) && !deps.inUse(app.cortex)) return true;
    if (waited >= LET_GO_MS) return false;
    await service.sleep(LOOK_MS);
  }
}

/** Switches the service off and returns once it is really gone. It stays installed. Goes on as it was when it can't. */
async function switchOff(deps: KeepConnectedDeps): Promise<void> {
  const why = whyNotOff(deps);
  if (why) throw new Refusal(why);
  const { service } = deps;
  const before = service.switches();
  // First, so that nothing takes it for one that is on: the app looks at them, and so does a login meanwhile.
  service.setSwitches({ runner: false, cortex: false, now: ["runner", "cortex"] });
  const { status, stderr } = service.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
  const failed =
    status !== 0
      ? `systemd couldn't stop it${stderr.trim() ? `: ${stderr.trim()}` : ""}`
      : !(await gone(deps))
        ? "The background service was stopped, but something still uses its data"
        : // It may have begun to update itself since.
          whyNotOff(deps);
  if (!failed) return;
  service.setSwitches(before);
  throw new Refusal(andThen(failed, notAgain(service.run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]))));
}

/** Switches the installed service on again, for an app whose own server didn't start after `off`. */
function resume({ service }: KeepConnectedDeps, part: ServicePart): void {
  const before = service.switches();
  service.setSwitches({ runner: true, cortex: part === "cortex", now: [] });
  const { status, stderr } = service.run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]);
  if (status === 0) return;
  // Off, as it is: the app then tries its own server once more, rather than one that isn't there.
  service.setSwitches(before);
  throw new Refusal(`systemd couldn't start it${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
}

const USAGE = `Usage: ${SERVER_LAUNCHER_NAME} ${KEEP_CONNECTED_COMMAND} can-on runner|cortex | can-off | fetch <version> | on runner|cortex <launcher> | off | resume runner|cortex`;

export async function keepConnected(args: readonly string[], deps: KeepConnectedDeps): Promise<KeepConnectedReply> {
  const [command, first, second] = args;
  const part = ServicePart.safeParse(first).data;
  const answer = (why: string | null): KeepConnectedReply => (why === null ? { ok: true } : { ok: false, why });
  try {
    if (command === "can-on" && part) return answer(whyNotOn(deps, part));
    if (command === "can-off") return answer(whyNotOff(deps));
    if (command === "fetch" && first && isReleaseVersion(first)) {
      return { ok: true, launcher: await fetchRelease(deps, first) };
    }
    if (command === "on" && part && second) await switchOn(deps, part, second);
    else if (command === "off") await switchOff(deps);
    else if (command === "resume" && part) resume(deps, part);
    else return { ok: false, why: USAGE };
    return { ok: true };
  } catch (error) {
    return { ok: false, why: messageOf(error) };
  }
}

export async function runKeepConnectedCommand(args: readonly string[]): Promise<number> {
  const ended = new AbortController();
  // The app ends it when a download is cancelled: what is half unpacked goes first.
  process.once("SIGTERM", () => ended.abort());
  const reply = await keepConnected(args, defaultDeps(process.env, ended.signal));
  console.log(JSON.stringify(reply));
  return reply.ok ? 0 : 1;
}

/** An AppImage's libraries are for the app: systemctl and the release's own Node are to have the system's. */
function withoutAppImage(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { APPDIR: mounted, LD_LIBRARY_PATH: _libraries, ...rest } = env;
  if (!mounted) return env;
  const path = (env.PATH ?? "").split(":").filter((folder) => folder !== mounted && !folder.startsWith(`${mounted}/`));
  return { ...rest, PATH: path.join(":") };
}

/** With the folders in full: a relative one is the app's working directory's, and the service starts in the user's home. */
function withFullPaths(env: NodeJS.ProcessEnv, from: string): NodeJS.ProcessEnv {
  const full = ["HOME", "CORTEX_HOME", "BOARD_HOME"].flatMap((name) => {
    const folder = env[brandEnv(name)]?.trim();
    return folder ? [[brandEnv(name), resolve(from, folder)]] : [];
  });
  return { ...env, ...Object.fromEntries(full) };
}

export function defaultDeps(given: NodeJS.ProcessEnv, signal?: AbortSignal): KeepConnectedDeps {
  const bare = withFullPaths(withoutAppImage(given), process.cwd());
  if (given.APPDIR) {
    // What this command starts takes its own environment.
    delete process.env.LD_LIBRARY_PATH;
    if (bare.PATH !== undefined) process.env.PATH = bare.PATH;
  }
  // What an installed service was given beyond what the app says, a port it listens on say, stays.
  const service = serviceDeps(withFullPaths(withServiceSettings(bare), homedir()));
  const folders = (env: NodeJS.ProcessEnv): Folders => ({
    runner: serviceRunnerHome(env),
    cortex: env[brandEnv("CORTEX_HOME")] || defaultHomeDir("cortex"),
    port: env[brandEnv("PORT")]?.trim() || String(DEFAULT_RUNNER_PORT),
  });
  const wanted = bare[brandEnv("HOME")] || defaultHomeDir("runner");
  const app: Folders = { ...folders(bare), runner: wanted };
  // Without the app's own, which would hide where the service's is.
  const { [brandEnv("CORTEX_HOME")]: _app, ...others } = bare;
  const root = join(bare.XDG_DATA_HOME || join(homedir(), ".local", "share"), SERVER_LAUNCHER_NAME);
  return {
    service,
    app,
    installed: service.exists(servicePath(service))
      ? folders(withFullPaths(ofInstalledService(others), homedir()))
      : null,
    releases: releasesIn(root, { env: bare, log: { warn: (line: string) => console.error(line) } }),
    current: () => installedVersion(root),
    linkCommand: () => linkCommand(root),
    updating: () => {
      try {
        return updateFiles(root).mark() !== null;
      } catch {
        // One that can't be read is one that isn't over.
        return true;
      }
    },
    newer: (homeDir) => dataIsNewer({ homeDir, dbPath: join(homeDir, "data.sqlite") }),
    inUse: dataFolderInUse,
    loginPath: createLoginPath({ env: bare }),
    ...(signal ? { signal } : {}),
  };
}

/** `~/.local/bin/<id>-server`, as the install script makes it. A file of the user's own with that name stays. */
function linkCommand(root: string): void {
  const command = join(homedir(), ".local", "bin", SERVER_LAUNCHER_NAME);
  const target = join(root, "current", "bin", SERVER_LAUNCHER_NAME);
  const there = lstatSync(command, { throwIfNoEntry: false });
  if (there && !there.isSymbolicLink()) return;
  mkdirSync(dirname(command), { recursive: true });
  const next = `${command}.${process.pid}`;
  symlinkSync(target, next);
  renameSync(next, command);
}
