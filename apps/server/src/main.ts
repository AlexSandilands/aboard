import { BRAND } from "@repo/contracts";
import { runServer } from "./run.ts";

const USAGE = `Usage:
  ${BRAND.id}-server [--runner]           start the server (--runner: the headless runner role, no web app)
  ${BRAND.id}-server service install       run the runner as a background service that survives logout
  ${BRAND.id}-server service uninstall     stop and remove that service
  ${BRAND.id}-server service status        whether the service is installed, running and answering
  ${BRAND.id}-server pair                  print a one-time code to pair this machine with a board
  ${BRAND.id}-server pair list             the board this machine is paired with
  ${BRAND.id}-server pair revoke <id>      unpair a board (--all: every board)
  ${BRAND.id}-server --version`;

const args = process.argv.slice(2);
if (args[0] === "service") {
  const { runServiceCommand } = await import("./service/cli.ts");
  process.exitCode = await runServiceCommand(args.slice(1));
} else if (args[0] === "pair") {
  const { runPairCommand } = await import("./pairCli.ts");
  process.exitCode = runPairCommand(args.slice(1));
} else if (args.includes("--version")) {
  console.log(BRAND.version);
} else if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
} else if (args.every((arg) => arg === "--runner")) {
  await runServer(process.env, args);
} else {
  console.error(`Unknown arguments: ${args.join(" ")}\n\n${USAGE}`);
  process.exitCode = 2;
}
