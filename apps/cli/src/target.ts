import { AGENT_HARNESSES, BRAND, brandEnv, T3_THREAD_ENV_VAR, type ServerRole } from "@repo/contracts";
import { CliError, EXIT, type Cli } from "./cli.ts";
import { healthOf, unreachable, whyOf } from "./client.ts";
import { currentProfile, isLoopback, keyOf, profileNamed, readProfiles, serverUrl, type Profile } from "./profiles.ts";

// Which server a command goes to, and as whom (docs/features/cli.md#where-a-command-goes).

export interface Target {
  url: string;
  key: string | null;
  /** `runner`: this computer's, which passes commands on to its Cortex with an agent's rights. */
  via: "cortex" | "runner";
  /** The agent that asks, as Cortex is told. Null for the user at a terminal. */
  agent: string | null;
  /** The profile it came from, when it did. */
  profile: Profile | null;
}

/** What the user typed about it. */
export interface Asked {
  server?: string | undefined;
  profile?: string | undefined;
  agent?: string | undefined;
}

/** A server on this computer answers at once, or isn't there. */
const LOCAL_WITHIN_MS = 1_500;

/** The agent this runs under, by the variable its host sets for what it starts; null at a user's terminal. */
export function agentIn(env: NodeJS.ProcessEnv): string | null {
  for (const [harness, { idEnvVar }] of Object.entries(AGENT_HARNESSES)) if (env[idEnvVar]) return harness;
  return env[T3_THREAD_ENV_VAR] ? "t3-code" : null;
}

/** Who asks: the agent `--agent` names, or the one it runs under, which no value of that flag can hide. */
export const askerOf = (cli: Pick<Cli, "env">, asked: Pick<Asked, "agent">): string | null =>
  asked.agent?.trim() || agentIn(cli.env);

const notSignedIn = (message: string): CliError =>
  new CliError(message, { exit: EXIT.unreachable, code: "NOT_SIGNED_IN" });

async function roleAt(cli: Cli, url: string): Promise<ServerRole | null> {
  const health = await healthOf(cli, url, LOCAL_WITHIN_MS).catch(() => null);
  return health && health.role !== "board" ? health.role : null;
}

/** The server named, by a flag or the environment, or null when none was. */
async function named(cli: Cli, asked: Asked, agent: string | null): Promise<Target | null> {
  const file = readProfiles(cli);
  if (asked.profile !== undefined) {
    if (asked.server !== undefined)
      throw new CliError("Give --profile or --server, not both", { exit: EXIT.usage, code: "USAGE" });
    const profile = profileNamed(file, asked.profile);
    return { url: profile.url, key: await keyOf(cli, profile), via: "cortex", agent, profile };
  }
  const given = asked.server ?? cli.env[brandEnv("SERVER")]?.trim();
  const envKey = cli.env[brandEnv("KEY")]?.trim() || null;
  if (!given) {
    if (envKey) throw notSignedIn(`${brandEnv("KEY")} is set without ${brandEnv("SERVER")}, the address it is for`);
    return null;
  }
  const url = serverUrl(given);
  // The variable's key is for the variable's server alone: another one typed must not be sent it.
  const fromEnv = cli.env[brandEnv("SERVER")]?.trim();
  if (envKey && fromEnv && serverUrl(fromEnv) === url) return { url, key: envKey, via: "cortex", agent, profile: null };
  const profile = [currentProfile(file), ...file.profiles].find((p) => p?.url === url) ?? null;
  if (profile) return { url, key: await keyOf(cli, profile), via: "cortex", agent, profile };
  if (isLoopback(url)) {
    let health;
    try {
      health = await healthOf(cli, url);
    } catch (error) {
      throw unreachable(url, whyOf(error));
    }
    if (health?.role === "runner") return { url, key: null, via: "runner", agent: agent ?? "terminal", profile: null };
    if (health?.role === "cortex") return { url, key: null, via: "cortex", agent, profile: null };
    throw unreachable(url, `that isn't ${BRAND.name}`);
  }
  throw notSignedIn(`This computer isn't signed in to ${url}. Sign in with \`${BRAND.id} login ${url}\``);
}

/**
 * Where a command goes. An agent's goes through this computer's runner, which every machine that runs agents has, and
 * whose word on its rights is Cortex's to check. The user's goes where they signed in, else to this computer's Cortex.
 */
export async function findTarget(cli: Cli, asked: Asked = {}): Promise<Target> {
  const agent = askerOf(cli, asked);
  const chosen = await named(cli, asked, agent);
  if (chosen) return chosen;
  const throughRunner = async (as: string): Promise<Target | null> =>
    (await roleAt(cli, cli.localRunner)) === "runner"
      ? { url: cli.localRunner, key: null, via: "runner", agent: as, profile: null }
      : null;
  if (agent) {
    const runner = await throughRunner(agent);
    if (runner) return runner;
  }
  const profile = currentProfile(readProfiles(cli));
  if (profile) return { url: profile.url, key: await keyOf(cli, profile), via: "cortex", agent, profile };
  if ((await roleAt(cli, cli.localCortex)) === "cortex") {
    return { url: cli.localCortex, key: null, via: "cortex", agent, profile: null };
  }
  const runner = agent ? null : await throughRunner("terminal");
  if (runner) {
    cli.say(
      `You aren't signed in here, so this goes through this computer's runner, with an agent's rights. Sign in with \`${BRAND.id} login\`.`,
    );
    return runner;
  }
  throw notSignedIn(
    `This computer isn't signed in to a Cortex. Sign in with \`${BRAND.id} login <address>\`, such as \`${BRAND.id} login https://cortex.example.com\``,
  );
}
