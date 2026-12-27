import { brandEnv } from "@repo/contracts";

/** The product's variables that the background service keeps from the shell that installed it. */
const KEPT = [
  "HOME",
  "PORT",
  "BIND",
  // Where the old board server kept its data, which the local Cortex brings boards in from.
  "BOARD_HOME",
  "CORTEX_HOME",
  "CORTEX_PORT",
  "CORTEX_BIND",
  "RELEASE_URL",
].map((name) => brandEnv(name));

/** Those that are set in `env`: what an install over the service has to be given again to leave it as it is. */
export function keptEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(KEPT.flatMap((name) => (env[name] ? [[name, env[name]]] : [])));
}
