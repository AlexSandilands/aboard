import { BRAND, SERVICE_FLAG } from "@repo/contracts";
import { runServer, runService } from "./run.ts";

const USAGE = `Usage:
  ${BRAND.id}-server [--runner]           start the server (--runner: the headless runner role, no web app)
  ${BRAND.id}-server --service             run both in this process, as the background service does
  ${BRAND.id}-server service install       run the runner as a background service that survives logout
  ${BRAND.id}-server service uninstall     stop and remove that service
  ${BRAND.id}-server service status        whether the service is installed, running and answering
  ${BRAND.id}-server service server on     also run the local server in it, the board for this machine (off: stop it)
  ${BRAND.id}-server service runner off    stop running tasks for another board in it (on: start again)
  ${BRAND.id}-server connect <url> [code]  connect this machine to a board it can reach, such as one in the cloud
  ${BRAND.id}-server connect status        the board it connects to, and whether it is connected
  ${BRAND.id}-server connect stop          stop connecting to it
  ${BRAND.id}-server pair                  print a one-time code to pair this machine with a board
  ${BRAND.id}-server pair list             the board this machine is paired with
  ${BRAND.id}-server pair revoke <id>      unpair a board (--all: every board)
  ${BRAND.id}-server sign-in setup         print a one-time link that adds a passkey to this computer's Cortex
  ${BRAND.id}-server --version`;

const args = process.argv.slice(2);
if (args[0] === "service") {
  const { runServiceCommand } = await import("./service/cli.ts");
  process.exitCode = await runServiceCommand(args.slice(1));
} else if (args[0] === "pair") {
  const { runPairCommand } = await import("./pairCli.ts");
  process.exitCode = runPairCommand(args.slice(1));
} else if (args[0] === "sign-in") {
  const { runSignInCommand } = await import("./signInCli.ts");
  process.exitCode = runSignInCommand(args.slice(1));
} else if (args[0] === "connect") {
  const { runConnectCommand } = await import("./connectCli.ts");
  process.exitCode = await runConnectCommand(args.slice(1));
} else if (args.includes("--version")) {
  console.log(BRAND.version);
} else if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
} else if (args.length === 1 && args[0] === SERVICE_FLAG) {
  await runService(process.env);
} else if (args.every((arg) => arg === "--runner")) {
  await runServer(process.env, args);
} else {
  console.error(`Unknown arguments: ${args.join(" ")}\n\n${USAGE}`);
  process.exitCode = 2;
}
