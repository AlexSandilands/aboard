import {
  BRAND,
  DEFAULT_RUNNER_PORT,
  JOIN_HERE_COMMAND,
  KEEP_CONNECTED_COMMAND,
  SERVICE_FLAG,
  brandEnv,
  localCortexEnv,
} from "@repo/contracts";
import { endCommand } from "./cli/endCommand.ts";
import { defaultHomeDir } from "./config.ts";
import { runServer, runService } from "./run.ts";

const USAGE = `Usage:
  ${BRAND.id}-server setup                 the first run: where Cortex runs (this machine, the cloud, somewhere else)
  ${BRAND.id}-server --cortex              run Cortex on this computer, with local sign-in and this computer's runner
  ${BRAND.id}-server [--runner]           start Cortex signing in as it does in the cloud (--runner: a runner, no web app)
  ${BRAND.id}-server --service             run both in this process, as the background service does
  ${BRAND.id}-server service install       run the runner as a background service that survives logout
  ${BRAND.id}-server service install --cortex  the same, with this computer's Cortex and its runner inside it
  ${BRAND.id}-server service uninstall     stop and remove that service
  ${BRAND.id}-server service status        whether the service is installed, running and answering
  ${BRAND.id}-server service cortex on     run this computer's Cortex in it, with the runner inside (off: stop both)
  ${BRAND.id}-server service runner off    stop running tasks for a Cortex elsewhere in it (on: start again)
  ${BRAND.id}-server connect <url> [code]  connect this machine to a board it can reach, such as one in the cloud
  ${BRAND.id}-server connect status        the board it connects to, and whether it is connected
  ${BRAND.id}-server connect stop          stop connecting to it
  ${BRAND.id}-server share-sessions on|off  whether this machine lets others read its agent sessions' transcripts (only here)
  ${BRAND.id}-server sign-in setup         print a one-time link that adds a passkey to this computer's Cortex
  ${BRAND.id}-server sign-in devices       list where you're signed in, and which can manage Cortex
  ${BRAND.id}-server sign-in allow <id>    let one of those devices manage Cortex
  ${BRAND.id}-server old-boards            what this computer's board server from before Cortex has
  ${BRAND.id}-server old-boards export [file]  write its boards to a file, to import on a Cortex elsewhere
  ${BRAND.id}-server --version`;

const args = process.argv.slice(2);
// A one-shot command sets this and ends through endCommand; the server branches leave it unset and keep running.
let code: number | undefined;
if (args[0] === "service") {
  const { runServiceCommand } = await import("./osService/cli.ts");
  code = await runServiceCommand(args.slice(1));
} else if (args[0] === "setup") {
  const { runSetupCommand } = await import("./osService/setup.ts");
  code = await runSetupCommand(args.slice(1));
} else if (args[0] === "sign-in") {
  const { runSignInCommand } = await import("./cli/signIn.ts");
  // The image's entry point runs this one on the data, and says how it was called itself.
  const program = process.env[brandEnv("COMMAND")];
  code = runSignInCommand(args.slice(1), program ? { program } : {});
} else if (args[0] === "old-boards") {
  const { runOldBoardsCommand } = await import("./oldBoards/cli.ts");
  code = await runOldBoardsCommand(args.slice(1));
} else if (args[0] === "connect") {
  const { runConnectCommand } = await import("./cli/connect.ts");
  code = await runConnectCommand(args.slice(1));
} else if (args[0] === JOIN_HERE_COMMAND) {
  // Not in the usage: the install script's, which `connect` and `setup` are the commands beside.
  const { runJoinHereCommand } = await import("./osService/joinHere.ts");
  code = await runJoinHereCommand(args.slice(1));
} else if (args[0] === KEEP_CONNECTED_COMMAND) {
  // Not in the usage: the desktop app's switch, for which `service` is the command.
  const { runKeepConnectedCommand } = await import("./osService/keepConnected.ts");
  code = await runKeepConnectedCommand(args.slice(1));
} else if (args[0] === "share-sessions") {
  const { runShareSessionsCommand } = await import("./cli/shareSessions.ts");
  code = runShareSessionsCommand(args.slice(1));
} else if (args.includes("--version")) {
  console.log(BRAND.version);
  code = 0;
} else if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  code = 0;
} else if (args.length === 1 && args[0] === SERVICE_FLAG) {
  await runService(process.env);
} else if (args.length === 1 && args[0] === "--cortex") {
  // This computer's Cortex, chosen by the flag: sign-in is `local`, never left to its default (ADR 0041).
  await runServer(
    localCortexEnv(process.env, {
      home: process.env[brandEnv("RUNNER_HOME")] || defaultHomeDir("runner"),
      port: Number(process.env[brandEnv("RUNNER_PORT")] || DEFAULT_RUNNER_PORT),
    }),
  );
} else if (args.every((arg) => arg === "--runner")) {
  await runServer(process.env, args);
} else {
  console.error(`Unknown arguments: ${args.join(" ")}\n\n${USAGE}`);
  code = 2;
}
if (code !== undefined) await endCommand(code);
