import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BoardRef,
  BRAND,
  DEFAULT_CORTEX_PORT,
  DEFAULT_RUNNER_PORT,
  DEFAULT_SERVER_PORT,
  ServerRole,
  brandEnv,
  localCortexEnv,
} from "@repo/contracts";
import { loadBucket, type BucketConfig } from "./bucketConfig.ts";
import type { SessionDirs } from "./integrations/agentSessions.ts";
import type { Boards } from "./boards/types.ts";
import { signInFileEnv } from "./serverMoves/signInFile.ts";
import { harnessHomesFrom, type HarnessHomes } from "./services/skillSync.ts";
import { PROXIES, loadProxy, loadSignIn, publicOrigin, type SignInConfig, type TrustedProxy } from "./signInConfig.ts";

export type ServerBind = "loopback" | "private" | "public";

export interface Config {
  /**
   * `board`; `runner`: the headless server on another machine, which serves no web app; or `cortex`: a board in the
   * cloud, where everything that needs the user's own computer is off (docs/features/cortex.md).
   */
  role: ServerRole;
  port: number;
  /**
   * Where the server listens. `loopback`: 127.0.0.1 only. `private`: every interface, serving only peers on this
   * machine, a LAN or the tailnet. It lets a board elsewhere reach a runner's machine API (ADR 0015), machines
   * elsewhere connect to a board, which shows them nothing else (ADR 0027), and other computers reach a Cortex with a
   * credential (ADR 0041). `public`: every interface, behind a host's proxy; a cloud server's option only (ADR 0026).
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
   * Registers /api/demo, which sets PR checks and pretend Sail runs so the README demo can be recorded with
   * the pollers off. Only the isolated sandbox sets it.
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
  /** The last LiteLLM price list fetched, with its fetch time (integrations/modelPrices.ts). Not backed up. */
  modelPricesPath: string;
  /**
   * A board's: the port of the runner it hosts when the user lets other machines run tasks here
   * (`brandEnv("RUNNER_PORT")`, else the runner's default; hostedRunner.ts).
   */
  hostedRunnerPort?: number;
  /**
   * A runner's: the instance id of the board it runs inside, in that board's process (hostedRunner.ts). Such a runner
   * updates with the app, never at a board's request, and won't pair with the board hosting it.
   */
  hostedBy?: string | null;
  /** With `hostedBy`: the instance ids of every board in that process, none of which it works for (ADR 0033). */
  besideBoards?: () => readonly string[];
  /** With `hostedBy`: the boards of the server it runs inside, which it reports to the server it works for (ADR 0038). */
  besideServer?: () => Boards | null;
  /** A board's in a server's list: what is in front of everything it serves, such as `/b/k3f9x2ab` (ADR 0033). */
  basePath?: string;
  /** With `basePath`: what is in front of its pages, which is nothing for the first board. Asked each time: it is told apart once archived. */
  pagePath?: () => string;
  /** With `basePath`: how a prompt names this board; null while the server has no other (withBoardNote). */
  boardRef?: () => BoardRef | null;
  /** A board's: the data dir of this machine's own runner. While one runs there, the board doesn't host another. */
  otherRunnerHome?: string;
  /**
   * A runner's: the data dir of this computer's board server (the desktop app's), whose boards it reports when that
   * server runs in a process of its own (ADR 0038).
   */
  boardHome?: string;
  /**
   * A Cortex's: where this computer's old board server kept its data (`brandEnv("BOARD_HOME")`, else `~/.<id>`), which
   * it reads to bring those boards in (#410). Never written to until the owner removes it.
   */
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

/** `config` with some of it replaced. Its port stays `config`'s own: one asked for as 0 is only known once the server listens. */
export function configWith<C extends Pick<Config, "port">, O extends object>(config: C, own: O): C & O {
  return Object.defineProperty({ ...config, ...own }, "port", { get: () => config.port, enumerable: true });
}

/**
 * Where the user opens the board, without a slash at the end: this server when it serves the built web app, else the Vite dev server. A cloud server
 * is opened at the address its owner signs in at.
 */
export function boardUrlOf({
  webDist,
  port,
  webPort,
  role,
  signIn,
  pagePath,
}: Pick<Config, "port" | "webPort"> & Partial<Pick<Config, "webDist" | "role" | "signIn" | "pagePath">>): string {
  const basePath = pagePath?.() ?? "";
  if (signIn) return publicOrigin(signIn, port) + basePath;
  return `http://127.0.0.1:${role === "cortex" || (webDist && existsSync(webDist)) ? port : webPort}${basePath}`;
}

/**
 * This server's MCP endpoint for what a board starts itself: its runs, sessions and threads get the board's own address,
 * so they can't reach another board through it.
 */
export const boardMcpUrl = ({
  port,
  basePath = "",
}: Pick<Config, "port"> & Partial<Pick<Config, "basePath">>): string => `http://127.0.0.1:${port}${basePath}/mcp`;

/**
 * `~/.<id>`, or `~/.<id>-<role>` for any other role: with its own data dir (and port), a runner beside a board on the
 * same machine shares neither its database nor its port.
 */
export function defaultHomeDir(role: ServerRole, home = homedir()): string {
  return join(home, role === "board" ? `.${BRAND.id}` : `.${BRAND.id}-${role}`);
}

/** The built web app: beside the server in its release (scripts/tarball.ts), else the repo's. */
function builtWeb(): string {
  const [release, repo] = ["./web/", "../../web/dist/"].map((path) => fileURLToPath(new URL(path, import.meta.url)));
  return existsSync(release!) ? release! : repo!;
}

const DEFAULT_PORTS: Record<ServerRole, number> = {
  board: DEFAULT_SERVER_PORT,
  runner: DEFAULT_RUNNER_PORT,
  cortex: DEFAULT_CORTEX_PORT,
};

/**
 * Env vars are prefixed with the product id, e.g. `ABOARD_HOME`. `--runner` among `argv` picks the runner role.
 * `apps/cortex` picks its role with the env var.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: readonly string[] = []): Config {
  const roleEnv = env[brandEnv("ROLE")];
  const parsedRole = ServerRole.safeParse(roleEnv || "board");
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
  const cloud = role === "cortex" ? loadCloud(env, bindEnv) : {};
  const localRunner = role === "cortex" ? loadLocalRunner(env, cloud.signIn!) : undefined;
  const homeDir = env[brandEnv("HOME")] ?? defaultHomeDir(role);
  mkdirSync(homeDir, { recursive: true });
  const local = role === "cortex" ? cloudHomes(homeDir) : localHomes(env);
  return {
    role,
    port: Number(env[brandEnv("PORT")] ?? DEFAULT_PORTS[role]),
    webPort: Number(env[brandEnv("WEB_PORT")] ?? 5317),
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
    ...(localRunner === undefined ? {} : { localRunner }),
    ...(role === "board"
      ? {
          hostedRunnerPort: Number(env[brandEnv("RUNNER_PORT")] || DEFAULT_RUNNER_PORT),
          otherRunnerHome: env[brandEnv("RUNNER_HOME")] || defaultHomeDir("runner"),
        }
      : role === "runner"
        ? { boardHome: env[brandEnv("BOARD_HOME")] || defaultHomeDir("board") }
        : { oldBoardHome: env[brandEnv("BOARD_HOME")] || defaultHomeDir("board") }),
  };
}

/** What only a cloud server reads: its sign-in, its proxy and its bucket. */
function loadCloud(env: NodeJS.ProcessEnv, bind: ServerBind): Pick<Config, "signIn" | "proxy" | "bucket"> {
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
    signIn: loadSignIn(env, { bind, proxy }),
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
  return {
    homeDir: env[brandEnv("RUNNER_HOME")] || defaultHomeDir("runner"),
    port: Number(env[brandEnv("RUNNER_PORT")] || DEFAULT_RUNNER_PORT),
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
 * The configs of the servers of a machine's background service (service/supervisor.ts). The runner's are the ones it
 * has on its own, so an install from before the service held more carries on. The board's and Cortex's have names of
 * their own, and their folders are made only once they are switched on.
 *
 * Cortex here is this computer's (ADR 0041): `local` sign-in, whatever the environment says, as choosing to run it on
 * this computer is what chooses `local`; and this computer's runner inside it, on the runner's own data dir and port, the
 * ones the service's runner would have.
 */
export function serviceConfigs(env: NodeJS.ProcessEnv = process.env): {
  runner: Config;
  server: () => Config;
  cortex: () => Config;
} {
  const { [brandEnv("ROLE")]: _role, ...shared } = env;
  const named = (prefix: string, name: string) => env[brandEnv(`${prefix}_${name}`)];
  const runner = loadConfig(shared, ["--runner"]);
  return {
    runner,
    server: () =>
      loadConfig({
        ...shared,
        [brandEnv("HOME")]: named("BOARD", "HOME"),
        [brandEnv("PORT")]: named("BOARD", "PORT"),
        [brandEnv("BIND")]: named("BOARD", "BIND"),
      }),
    // A Cortex a server move brought here signs in as the move's wizard said (serverMoves/signInFile.ts).
    cortex: () =>
      loadConfig({
        ...localCortexEnv(shared, { home: runner.homeDir, port: runner.port }),
        ...signInFileEnv(runner.homeDir),
      }),
  };
}

/** The data dir of the runner a board hosts: a folder of the board's own. */
export const hostedRunnerHome = (board: Pick<Config, "homeDir">): string => join(board.homeDir, "runner");

/**
 * The config of the runner a board hosts (hostedRunner.ts): the board's own, with the runner's data in a folder of the
 * board's data dir, so it shares no table, backup or worktree with the board, and the sandbox's throwaway board takes
 * its runner with it.
 */
export function hostedRunnerConfig(
  board: Config,
  instanceIds: () => string[],
  bind: ServerBind,
  boards?: () => Boards | null,
): Config {
  const homeDir = hostedRunnerHome(board);
  mkdirSync(homeDir, { recursive: true });
  return {
    ...board,
    role: "runner",
    port: board.hostedRunnerPort ?? DEFAULT_RUNNER_PORT,
    bind,
    homeDir,
    dbPath: join(homeDir, "data.sqlite"),
    webDist: null,
    demo: false,
    worktreesDir: join(homeDir, "worktrees"),
    attachmentsDir: join(homeDir, "attachments"),
    modelPricesPath: join(homeDir, "model-prices.json"),
    hostedRunnerPort: undefined,
    hostedBy: instanceIds()[0] ?? null,
    besideBoards: instanceIds,
    ...(boards ? { besideServer: boards } : {}),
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
  };
}
