import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BoardRef,
  BRAND,
  CortexStarter,
  DEFAULT_CORTEX_PORT,
  DEFAULT_RUNNER_PORT,
  ServerRole,
  brandEnv,
  localCortexEnv,
} from "@repo/contracts";
import { folderKind, runnerRefusal } from "./boards/legacyFolder.ts";
import { loadBucket, type BucketConfig } from "./bucketConfig.ts";
import type { SessionDirs } from "./integrations/agents/agentSessions.ts";
import { withServiceSettings } from "./osService/installedService.ts";
import { keptEnv } from "./osService/keptEnv.ts";
import { signInFileEnv } from "./serverMoves/signInFile.ts";
import { harnessHomesFrom, type HarnessHomes } from "./services/skillSync.ts";
import {
  PROXIES,
  keepCookieSecret,
  loadProxy,
  loadSignIn,
  type SignInConfig,
  type TrustedProxy,
} from "./signInConfig.ts";

export type ServerBind = "loopback" | "private" | "public";

export interface Config {
  /**
   * `cortex`: the server of every board, on this computer or in the cloud, where everything that needs a computer is
   * a machine's (docs/features/cortex.md); or `runner`: the headless server on a machine, which serves no web app.
   */
  role: ServerRole;
  port: number;
  /**
   * Where the server listens. `loopback`: 127.0.0.1 only. `private`: every interface, serving only peers on this
   * machine, a LAN or the tailnet: machines elsewhere join and connect to Cortex, and other computers reach it with a
   * credential (ADR 0041). A runner's machine API answers only its descriptor on the listener; Cortex calls the rest
   * over the connection the runner opened (ADR 0027). `public`: every interface, behind a host's proxy; Cortex's
   * option only (ADR 0026).
   */
  bind: ServerBind;
  /** The Vite dev server's port. It proxies browser requests with its own Origin, which the guard allows. */
  webPort: number;
  host: string;
  homeDir: string;
  dbPath: string;
  /** Optional bearer token required on /api and /mcp when set. */
  token: string | null;
  /** Directory of the built web app to serve, if present. A runner has none. */
  webDist: string | null;
  /** Home of the T3 Code install to integrate with (`~/.t3`). */
  t3Home: string;
  /** Disable background pollers (tests). */
  pollers: boolean;
  /**
   * Registers /api/demo, which sets what a machine and the providers' plan limits report, so the sandbox can show
   * their states without a machine or a login for each. Only the isolated sandbox sets it.
   */
  demo?: boolean;
  /** The user's home folder, where harnesses install skills (`~/.claude/skills`). */
  userHome: string;
  /** Each harness's folder (CLAUDE_CONFIG_DIR, COPILOT_HOME, CODEX_HOME or the default), where the board skill goes. */
  harnessHomes: HarnessHomes;
  /** Where Claude Code and Copilot CLI keep their running sessions, for linked sessions' status. */
  sessionDirs: SessionDirs;
  /** Where Sail's headless runs get their git worktrees. */
  worktreesDir: string;
  /** Where pasted images are stored, one folder per task. */
  attachmentsDir: string;
  /**
   * Where the headless server's release files are, instead of GitHub (`brandEnv("RELEASE_URL")`): a board uses it to
   * install and update machines, a runner to update itself. For trying those without publishing a release.
   */
  releaseUrl?: string | null;
  /** The last LiteLLM price list fetched, with its fetch time (integrations/usage/modelPrices.ts). Not backed up. */
  modelPricesPath: string;
  /** A Cortex's: what started it, which decides how it is updated (`brandEnv("RUN_BY")`); `other` when nothing said. */
  startedBy?: CortexStarter;
  /** Cortex's page at the host it runs on, where it is updated, when what started it says so: the image does on Railway. */
  hostPage?: string | null;
  /**
   * In the image: its version, what it offers a release it starts from its volume (`IMAGE_LEVEL`, ADR 0060), and whether
   * there is a volume. Its entry point says so.
   */
  image?: { version: string; level: number; volume: boolean };
  /** With the background service: the variables it was installed with, which installing a new version has to keep. */
  serviceEnv?: Record<string, string>;
  /** A board's in a server's list: what is in front of everything it serves, such as `/b/k3f9x2ab` (ADR 0033). */
  basePath?: string;
  /** With `basePath`: what is in front of its pages in a link that lasts, which is nothing for the first board. Asked each time: it is told apart once archived. */
  pagePath?: () => string;
  /** With `basePath`: how a prompt names this board; null while the server has no other (withBoardNote). */
  boardRef?: () => BoardRef | null;
  /** A Cortex's: this computer's old board server's folder (oldBoardHomeOf). */
  oldBoardHome?: string;
  /** A cloud server's, which doesn't start without it: who may sign in, and through what (ADR 0026). */
  signIn?: SignInConfig;
  /** A cloud server's: the proxy whose headers it believes; none unless set. */
  proxy?: TrustedProxy;
  /** A cloud server's: the bucket its images are copied to, beside the database, which Litestream copies. */
  bucket?: BucketConfig | null;
  /**
   * A cloud server's: this computer's runner, which it starts in its own process and joins to itself (ADR 0041,
   * localRunner.ts). Null when switched off (`brandEnv("LOCAL_RUNNER")`), which is the default unless sign-in is `local`.
   */
  localRunner?: LocalRunnerConfig | null;
  /** A runner's: it runs inside a Cortex's process on this computer, and updates with it, never at a board's request. */
  insideCortex?: boolean;
}

/** Where a Cortex's runner keeps its data, the port it listens on, and the agent apps of this computer it uses. */
export interface LocalRunnerConfig extends LocalHomes {
  /** The runner's own data dir, not a folder of Cortex's, so it stays with this computer when Cortex moves. */
  homeDir: string;
  port: number;
}

/**
 * Whether this is the Cortex of the user's own computer: nobody signs in, and the computer's runner is inside it. Its
 * `gh` is then the user's, and the server may use it (ADR 0049); a server anywhere else never runs one.
 */
export const isOwnComputer = ({
  role,
  signIn,
  localRunner,
}: Pick<Config, "role" | "signIn" | "localRunner">): boolean =>
  role === "cortex" && signIn?.provider.kind === "local" && Boolean(localRunner);

/**
 * What a server listens on, for its log. `host` is only the address callers on this computer are told: with `private`
 * and `public` it listens on every interface.
 */
export function listeningOn({ bind, host }: Pick<Config, "bind" | "host">, port: number): string {
  if (bind === "loopback") return `http://${host}:${port}`;
  const callers = bind === "private" ? "for private networks only" : "behind its proxy";
  return `every network interface, port ${port}, ${callers}`;
}

/** `config` with some of it replaced. Its port stays `config`'s own: one asked for as 0 is only known once the server listens. */
export function configWith<C extends Pick<Config, "port">, O extends object>(config: C, own: O): C & O {
  return Object.defineProperty({ ...config, ...own }, "port", { get: () => config.port, enumerable: true });
}

/**
 * Where the user opens the board, without a slash at the end: the address its owner signs in at, when the sign-in has
 * one (a cloud server); else this server when it serves the built web app, or the Vite dev server when it doesn't
 * (`pnpm dev`, the sandbox), which is where a local Cortex's pages are then.
 */
export function boardUrlOf({
  webDist,
  port,
  webPort,
  signIn,
  pagePath,
}: Pick<Config, "port" | "webPort"> & Partial<Pick<Config, "webDist" | "signIn" | "pagePath">>): string {
  const basePath = pagePath?.() ?? "";
  if (signIn?.origin) return signIn.origin + basePath;
  return `http://127.0.0.1:${webDist && existsSync(webDist) ? port : webPort}${basePath}`;
}

/**
 * This server's MCP endpoint for what a board starts itself: its runs, sessions and threads get the board's own address,
 * so they can't reach another board through it.
 */
export const boardMcpUrl = ({
  port,
  basePath = "",
}: Pick<Config, "port"> & Partial<Pick<Config, "basePath">>): string => `http://127.0.0.1:${port}${basePath}/mcp`;

/** Marks the MCP endpoint of a run Sail starts without a thread, whose agent nobody talks to (`forRun`). */
const RUN_PARAM = "run";

/**
 * The endpoint for a run started without a thread, marked so that it isn't offered approve_task (ADR 0056). It only keeps the
 * tool out of the way: an agent with a shell can call the endpoint without the mark.
 */
export const forRun = (mcpUrl: string): string => `${mcpUrl}?${RUN_PARAM}=1`;
/** The same endpoint as a user would register it: with the mark, none of their chats would be offered the tool. */
export const withoutRunMark = (mcpUrl: string): string => mcpUrl.replace(`?${RUN_PARAM}=1`, "");
export const isForRun = (url: string): boolean => new URL(url).searchParams.has(RUN_PARAM);

/** `~/.<id>-<role>`: with its own data dir (and port), a runner beside a Cortex on one computer shares neither. */
export function defaultHomeDir(role: ServerRole, home = homedir()): string {
  return join(home, `.${BRAND.id}-${role}`);
}

/**
 * Where this computer's old board server kept its data (`brandEnv("BOARD_HOME")`, else `~/.<id>`), from before Cortex
 * served every board: read to bring its boards in, never written to.
 */
export const oldBoardHomeOf = (env: NodeJS.ProcessEnv = process.env, home = homedir()): string =>
  env[brandEnv("BOARD_HOME")] || join(home, `.${BRAND.id}`);

/** The built web app: beside the server in its release (scripts/tarball.ts), else the repo's. */
function builtWeb(): string {
  const [release, repo] = ["./web/", "../../web/dist/"].map((path) => fileURLToPath(new URL(path, import.meta.url)));
  return existsSync(release!) ? release! : repo!;
}

const DEFAULT_PORTS: Record<ServerRole, number> = {
  runner: DEFAULT_RUNNER_PORT,
  cortex: DEFAULT_CORTEX_PORT,
};

/** Which variables name the data dir and the port, and whether the data dir is made. */
interface ConfigSource {
  homeVar?: "HOME" | "RUNNER_HOME";
  portVar?: "PORT" | "RUNNER_PORT";
  createHome?: boolean;
}

/**
 * The runner a command on this computer is about, without making its folder: the one `HOME` and `PORT` name, as for
 * `--runner`, else the one `RUNNER_HOME` and `RUNNER_PORT` do, as for this computer's Cortex, else the background
 * service's, which keeps the folder it was installed with whatever shell this is.
 */
export function runnerCommandConfig(given: NodeJS.ProcessEnv = process.env): Config {
  const env = runnerCommandEnv(given);
  return loadConfig(env, ["--runner"], {
    homeVar: runnerCommandHomeVar(env),
    portVar: !isGiven(env, "PORT") && isGiven(env, "RUNNER_PORT") ? "RUNNER_PORT" : "PORT",
    createHome: false,
  });
}

const isGiven = (env: NodeJS.ProcessEnv, key: string) => Boolean(env[brandEnv(key)]?.trim());
const runnerCommandHomeVar = (env: NodeJS.ProcessEnv) =>
  !isGiven(env, "HOME") && isGiven(env, "RUNNER_HOME") ? "RUNNER_HOME" : "HOME";

/** `env`, with the folder and port of the installed service's runner where it names no folder. */
function runnerCommandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (isGiven(env, "HOME") || isGiven(env, "RUNNER_HOME")) return env;
  const service = withServiceSettings(env);
  const [home, port] = [brandEnv("HOME"), brandEnv("PORT")];
  return {
    ...env,
    ...(isGiven(service, "HOME") ? { [home]: serviceRunnerHome(service) } : {}),
    ...(isGiven(env, "RUNNER_PORT") ? {} : { [port]: service[port] }),
  };
}

/** The data dir `runnerCommandConfig` picks, also one it would refuse. */
export function runnerCommandHome(given: NodeJS.ProcessEnv = process.env): string {
  const env = runnerCommandEnv(given);
  return env[brandEnv(runnerCommandHomeVar(env))]?.trim() || defaultHomeDir("runner");
}

/**
 * Env vars are prefixed with the product id, e.g. `ABOARD_HOME`. `--runner` among `argv` picks the runner role.
 * `apps/cortex` picks its role with the env var.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = [],
  { homeVar = "HOME", portVar = "PORT", createHome = true }: ConfigSource = {},
): Config {
  const roleEnv = env[brandEnv("ROLE")];
  const parsedRole = ServerRole.safeParse(roleEnv || "cortex");
  if (!parsedRole.success)
    throw new Error(`${brandEnv("ROLE")} must be ${ServerRole.options.join(", ")}, not "${roleEnv}"`);
  const role = argv.includes("--runner") ? "runner" : parsedRole.data;
  const bindEnv = env[brandEnv("BIND")] || "loopback";
  if (bindEnv !== "loopback" && bindEnv !== "private" && bindEnv !== "public") {
    throw new Error(`${brandEnv("BIND")} must be loopback, private or public, not "${bindEnv}"`);
  }
  if (bindEnv === "public" && role !== "cortex") {
    throw new Error(`${brandEnv("BIND")}=public is for a cloud server; a ${role} has no sign-in to put before it`);
  }
  // Set but empty is unset: an empty folder would be wherever the server was started from.
  const givenHome = env[brandEnv(homeVar)]?.trim();
  const homeDir = givenHome || defaultHomeDir(role);
  // A runner's store is a board database it upgrades: on the old board server's folder it would upgrade that board in
  // place, which Cortex only ever reads to bring its boards in.
  const refused = role === "runner" ? runnerRefusal(homeDir, brandEnv(homeVar), Boolean(givenHome)) : null;
  if (refused) throw new Error(refused);
  const cloud = role === "cortex" ? loadCloud(env, bindEnv, homeDir) : {};
  const localRunner = role === "cortex" ? loadLocalRunner(env, cloud.signIn!) : undefined;
  if (createHome) mkdirSync(homeDir, { recursive: true });
  const local = role === "cortex" ? cloudHomes(homeDir) : localHomes(env);
  return {
    role,
    port: portOf(env, portVar, DEFAULT_PORTS[role]),
    webPort: portOf(env, "WEB_PORT", 5317),
    host: "127.0.0.1",
    bind: bindEnv,
    homeDir,
    dbPath: join(homeDir, "data.sqlite"),
    token: env[brandEnv("TOKEN")] || null,
    webDist: role !== "runner" ? (env[brandEnv("WEB_DIST")] ?? builtWeb()) : null,
    pollers: env[brandEnv("POLLERS")] !== "0",
    demo: env[brandEnv("DEMO")] === "1",
    ...local,
    worktreesDir: join(homeDir, "worktrees"),
    attachmentsDir: join(homeDir, "attachments"),
    modelPricesPath: join(homeDir, "model-prices.json"),
    releaseUrl: env[brandEnv("RELEASE_URL")] || null,
    ...cloud,
    ...(role === "cortex" ? { startedBy: loadStarter(env), hostPage: loadHostPage(env), ...loadImage(env) } : {}),
    ...(localRunner === undefined ? {} : { localRunner }),
    ...(role === "cortex" ? { oldBoardHome: oldBoardHomeOf(env) } : {}),
  };
}

function loadStarter(env: NodeJS.ProcessEnv): CortexStarter {
  const value = env[brandEnv("RUN_BY")]?.trim() || "other";
  const parsed = CortexStarter.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`${brandEnv("RUN_BY")} must be ${CortexStarter.options.join(", ")}, not "${value}"`);
}

/** Set by the image's entry point, which starts whichever version is newer: this one may be older or newer than it. */
function loadImage(env: NodeJS.ProcessEnv): Pick<Config, "image"> {
  const version = env[brandEnv("IMAGE_VERSION")]?.trim();
  if (!version) return {};
  const level = Number(env[brandEnv("IMAGE_LEVEL")]?.trim() || Number.NaN);
  if (!Number.isInteger(level)) throw new Error(`${brandEnv("IMAGE_LEVEL")} must be a number`);
  return { image: { version, level, volume: env[brandEnv("IMAGE_VOLUME")] === "1" } };
}

/** An address the page links to, so anything but http(s) is a mistake to stop at. */
function loadHostPage(env: NodeJS.ProcessEnv): string | null {
  const value = env[brandEnv("HOST_PAGE")]?.trim();
  if (!value) return null;
  if (/^https?:$/.test(URL.parse(value)?.protocol ?? "")) return value;
  throw new Error(`${brandEnv("HOST_PAGE")} must be an http or https address, not "${value}"`);
}

/**
 * A port variable, or `fallback` when it is unset or empty. Anything else that isn't a port is an error: `Number("")` is 0,
 * which listens on any free port, where no one would look for it.
 */
function portOf(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const value = env[brandEnv(key)]?.trim();
  if (!value) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`${brandEnv(key)} must be a port number, not "${value}"`);
  }
  return port;
}

/** What only a cloud server reads: its sign-in, its proxy and its bucket. */
function loadCloud(
  env: NodeJS.ProcessEnv,
  bind: ServerBind,
  homeDir: string,
): Pick<Config, "signIn" | "proxy" | "bucket"> {
  // One token for everything, which no one could revoke for one device; the guard would have to let it past sign-in.
  if (env[brandEnv("TOKEN")]) {
    throw new Error(`${brandEnv("TOKEN")} isn't for a cloud server, where each device has a credential of its own`);
  }
  const proxy = loadProxy(env);
  // It speaks plain http, so on a public address something before it has to hold the certificate.
  if (bind === "public" && !proxy) {
    throw new Error(
      `${brandEnv("BIND")}=public needs ${brandEnv("PROXY")}: the proxy that serves it over https (${PROXIES.join(", ")})`,
    );
  }
  return {
    signIn: loadSignIn(env, { bind, proxy, keptCookieSecret: () => keepCookieSecret(homeDir) }),
    proxy,
    bucket: loadBucket(env),
  };
}

/** A Cortex's runner, on with `local` sign-in unless switched off, and off otherwise unless switched on. */
function loadLocalRunner(env: NodeJS.ProcessEnv, signIn: SignInConfig): LocalRunnerConfig | null {
  const name = brandEnv("LOCAL_RUNNER");
  const value = env[name]?.trim() || null;
  if (value !== null && value !== "on" && value !== "off") throw new Error(`${name} must be on or off, not "${value}"`);
  if ((value ?? (signIn.provider.kind === "local" ? "on" : "off")) === "off") return null;
  const given = env[brandEnv("RUNNER_HOME")]?.trim();
  const homeDir = given || defaultHomeDir("runner");
  // Its runner's store is upgraded as the runner's own is (loadConfig).
  const refused = runnerRefusal(homeDir, brandEnv("RUNNER_HOME"), Boolean(given));
  if (refused) throw new Error(refused);
  return {
    homeDir,
    port: portOf(env, "RUNNER_PORT", DEFAULT_RUNNER_PORT),
    ...localHomes(env),
  };
}

type LocalHomes = Pick<Config, "userHome" | "harnessHomes" | "t3Home" | "sessionDirs">;

/** Where the agent apps on this computer keep their files. */
function localHomes(env: NodeJS.ProcessEnv): LocalHomes {
  // The sandbox points this at a throwaway folder, so installing skills from it never writes the real ~/.claude.
  const userHome = env[brandEnv("USER_HOME")] || homedir();
  const harnessHomes = harnessHomesFrom(env, userHome);
  return {
    userHome,
    harnessHomes,
    t3Home: env.T3CODE_HOME ?? join(homedir(), ".t3"),
    sessionDirs: {
      claudeDir: env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
      copilotDir: env.COPILOT_HOME || join(homedir(), ".copilot"),
      // Under the user home the board reads Antigravity's MCP entry and skills from (providers.ts geminiHome).
      antigravityDir: join(userHome, ".gemini", "antigravity-cli"),
      antigravityAppDir: join(userHome, ".gemini", "antigravity"),
      codexHome: harnessHomes.codex,
    },
  };
}

/**
 * The same for a cloud server: folders of its own data dir that nothing creates, whatever the environment says. Its host
 * has no agent apps of the user's, and one tried on a computer that does must not read or write theirs.
 */
function cloudHomes(homeDir: string): LocalHomes {
  const userHome = join(homeDir, "no-user-home");
  const harnessHomes = harnessHomesFrom({}, userHome);
  return {
    userHome,
    harnessHomes,
    t3Home: join(userHome, ".t3"),
    sessionDirs: {
      claudeDir: join(userHome, ".claude"),
      copilotDir: join(userHome, ".copilot"),
      antigravityDir: join(userHome, ".gemini", "antigravity-cli"),
      antigravityAppDir: join(userHome, ".gemini", "antigravity"),
      codexHome: harnessHomes.codex,
    },
  };
}

/**
 * The configs of the servers of a machine's background service (osService/supervisor.ts). The runner's are the ones it
 * has on its own, so an install from before the service held more carries on. Cortex's has names of its own, and its
 * folder is made only once it is switched on.
 *
 * Cortex here is this computer's (ADR 0041): `local` sign-in, whatever the environment says, as choosing to run it on
 * this computer is what chooses `local`; and this computer's runner inside it, on the runner's own data dir and port, the
 * ones the service's runner would have.
 */
/**
 * The data dir of the background service's runner. `HOME` set by an install before Cortex named the board server's
 * folder, so it is the runner's only while a runner's things are there, or for a runner yet to start there; a folder of
 * its own otherwise, and from then on, as it keeps its connection and switches there: once the old folder is removed, it
 * stays where it went (`folderKind`).
 */
export function serviceRunnerHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env[brandEnv("HOME")]?.trim();
  const own = defaultHomeDir("runner");
  if (!home) return own;
  const kind = folderKind(home);
  if (kind === "runner") return home;
  if (kind === "empty" && folderKind(own) !== "runner") return home;
  return own;
}

export function serviceConfigs(env: NodeJS.ProcessEnv = process.env): {
  runner: Config;
  cortex: () => Config;
} {
  const { [brandEnv("ROLE")]: _role, ...given } = env;
  // `HOME` that isn't the runner's (an old install's named the old board server's folder) is where Cortex reads the old
  // boards from, and the runner has a folder of its own.
  const home = given[brandEnv("HOME")]?.trim();
  const runnerHome = serviceRunnerHome(given);
  const shared =
    home && runnerHome !== home
      ? {
          ...given,
          [brandEnv("HOME")]: runnerHome,
          [brandEnv("BOARD_HOME")]: given[brandEnv("BOARD_HOME")] || home,
        }
      : given;
  const runner = loadConfig(shared, ["--runner"]);
  return {
    runner,
    // A Cortex a server move brought here signs in as the move's wizard said (serverMoves/signInFile.ts).
    cortex: () => ({
      ...loadConfig({
        ...localCortexEnv(shared, { home: runner.homeDir, port: runner.port }),
        ...signInFileEnv(runner.homeDir),
        [brandEnv("RUN_BY")]: "service",
      }),
      serviceEnv: keptEnv(env),
    }),
  };
}

/**
 * The config of a Cortex's runner (localRunner.ts): a runner of its own, like one in this computer's background service,
 * with the agent apps of this computer that Cortex itself never reads (`cloudHomes`). It updates with the app.
 */
export function localRunnerConfig(cortex: Config, runner: LocalRunnerConfig): Config {
  mkdirSync(runner.homeDir, { recursive: true });
  return {
    role: "runner",
    port: runner.port,
    bind: "loopback",
    webPort: cortex.webPort,
    host: "127.0.0.1",
    homeDir: runner.homeDir,
    dbPath: join(runner.homeDir, "data.sqlite"),
    token: null,
    webDist: null,
    pollers: cortex.pollers,
    userHome: runner.userHome,
    harnessHomes: runner.harnessHomes,
    t3Home: runner.t3Home,
    sessionDirs: runner.sessionDirs,
    worktreesDir: join(runner.homeDir, "worktrees"),
    attachmentsDir: join(runner.homeDir, "attachments"),
    modelPricesPath: join(runner.homeDir, "model-prices.json"),
    releaseUrl: cortex.releaseUrl ?? null,
    insideCortex: true,
    // The sandbox's /api/demo, on its runner too: what Stats shows of plan limits is the runners' answer.
    ...(cortex.demo ? { demo: true } : {}),
  };
}
