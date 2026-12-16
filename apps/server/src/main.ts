import { BRAND, DEFAULT_RUNNER_PORT, SERVICE_FLAG, brandEnv, localCortexEnv } from "@repo/contracts";
import { defaultHomeDir } from "./config.ts";
import { runServer, runService } from "./run.ts";

const USAGE = `Usage:
  ${BRAND.id}-server setup                 the first run: where Cortex runs (this machine, the cloud, somewhere else)
  ${BRAND.id}-server --cortex              run Cortex on this computer, with local sign-in and this computer's runner
  ${BRAND.id}-server [--runner]           start the server (--runner: the headless runner role, no web app)
  ${BRAND.id}-server --service             run both in this process, as the background service does
  ${BRAND.id}-server service install       run the runner as a background service that survives logout
  ${BRAND.id}-server service install --cortex  the same, with this computer's Cortex and its runner inside it
  ${BRAND.id}-server service uninstall     stop and remove that service
  ${BRAND.id}-server service status        whether the service is installed, running and answering
  ${BRAND.id}-server service server on     also run the local server in it, the board for this machine (off: stop it)
  ${BRAND.id}-server service cortex on     run this computer's Cortex in it, with the runner inside (off: stop both)
  ${BRAND.id}-server service runner off    stop running tasks for another board in it (on: start again)
  ${BRAND.id}-server connect <url> [code]  connect this machine to a board it can reach, such as one in the cloud
  ${BRAND.id}-server connect status        the board it connects to, and whether it is connected
  ${BRAND.id}-server connect stop          stop connecting to it
  ${BRAND.id}-server pair                  print a one-time code to pair this machine with a board
  ${BRAND.id}-server pair list             the board this machine is paired with
  ${BRAND.id}-server pair revoke <id>      unpair a board (--all: every board)
  ${BRAND.id}-server sign-in setup         print a one-time link that adds a passkey to this computer's Cortex
  ${BRAND.id}-server old-boards            what this computer's board server from before Cortex has
  ${BRAND.id}-server old-boards export [file]  write its boards to a file, to import on a Cortex elsewhere
  ${BRAND.id}-server --version`;

const args = process.argv.slice(2);
if (args[0] === "service") {
  const { runServiceCommand } = await import("./service/cli.ts");
  process.exitCode = await runServiceCommand(args.slice(1));
} else if (args[0] === "setup") {
  const { runSetupCommand } = await import("./service/setup.ts");
  process.exitCode = await runSetupCommand(args.slice(1));
} else if (args[0] === "pair") {
  const { runPairCommand } = await import("./pairCli.ts");
  process.exitCode = runPairCommand(args.slice(1));
} else if (args[0] === "sign-in") {
  const { runSignInCommand } = await import("./signInCli.ts");
  process.exitCode = runSignInCommand(args.slice(1));
} else if (args[0] === "old-boards") {
  const { runOldBoardsCommand } = await import("./oldBoards/cli.ts");
  process.exitCode = await runOldBoardsCommand(args.slice(1));
} else if (args[0] === "connect") {
  const { runConnectCommand } = await import("./connectCli.ts");
  process.exitCode = await runConnectCommand(args.slice(1));
} else if (args.includes("--version")) {
  console.log(BRAND.version);
} else if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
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
  process.exitCode = 2;
}
