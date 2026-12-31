import { resolve } from "node:path";
import { BRAND, type CarriedFile, type Command } from "@repo/contracts";
import { readImageFile } from "@repo/server/image-file";
import { argsOf, parse, type Globals } from "./args.ts";
import { CliError, EXIT, type Cli, type ExitCode } from "./cli.ts";
import { createClient } from "./client.ts";
import { complete, COMPLETE } from "./completion.ts";
import { follow } from "./follow.ts";
import { commandHelp, described, generalHelp, groupHelp } from "./help.ts";
import { OWN } from "./onThisComputer.ts";
import { findTarget, type Asked } from "./target.ts";

/** Runs what was typed after the program's name, and says what to exit with. */
export async function run(cli: Cli, argv: readonly string[]): Promise<ExitCode> {
  if (argv[0] === COMPLETE) {
    const offers = complete(cli, argv.slice(1));
    if (offers) cli.out(offers);
    return EXIT.done;
  }
  // Read before anything else is, so that words that make no command are refused as JSON too.
  let json = argv.includes("--json");
  try {
    const parsed = parse(argv);
    const { globals } = parsed;
    ({ json } = globals);
    if (globals.version) {
      cli.out(json ? JSON.stringify({ version: BRAND.version }) : BRAND.version);
      return EXIT.done;
    }
    if (parsed.kind === "none") {
      cli.out(generalHelp());
      return EXIT.done;
    }
    if (parsed.kind === "group") {
      cli.out(groupHelp(parsed.noun));
      return EXIT.done;
    }
    if (globals.help) {
      cli.out(json ? JSON.stringify(described(parsed.command), null, 2) : commandHelp(parsed.command));
      return EXIT.done;
    }
    const args = await fromStdin(cli, parsed.command, parsed.args);
    return await start(cli, parsed.command, args, globals);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    if (json) cli.out(JSON.stringify({ error: { code: error.code, message: error.message } }, null, 2));
    else cli.say(/[.!?]$/.test(error.message) ? error.message : `${error.message}.`);
    return error.exit;
  }
}

async function start(cli: Cli, command: Command, args: Record<string, unknown>, globals: Globals): Promise<ExitCode> {
  const asked: Asked = { server: globals.server, profile: globals.profile, agent: globals.agent };
  if (command.runs === "cli") {
    const own = OWN[command.name as keyof typeof OWN] as (args: unknown, on: unknown) => Promise<ExitCode>;
    return own(args, {
      cli,
      globals,
      asked,
      show: (data: unknown, text: string) => {
        cli.out(globals.json ? JSON.stringify(data, null, 2) : text);
        return EXIT.done;
      },
    });
  }
  const files = readFiles(cli, command, args);
  const target = await findTarget(cli, asked);
  const client = createClient(cli, target);
  const reply = await client.run({
    command: command.name,
    args,
    ...(globals.board === undefined ? {} : { board: globals.board }),
    ...(files.length > 0 ? { files } : {}),
    ...(globals.wait ? {} : { wait: false }),
  });
  return follow(cli, client, target, reply, globals);
}

/** Reads the text of a flag that was given `-`. */
async function fromStdin(cli: Cli, command: Command, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const from = argsOf(command).filter(
    (a) => !a.positional && a.type === "text" && a.value === "text" && args[a.key] === "-",
  );
  if (from.length === 0) return args;
  if (from.length > 1) {
    throw new CliError("Only one text can come from the standard input", { exit: EXIT.usage, code: "USAGE" });
  }
  return { ...args, [from[0]!.key]: (await cli.stdin()).trimEnd() };
}

/** The files the arguments name, which go along with the call: Cortex can't read them. */
function readFiles(cli: Cli, command: Command, args: Record<string, unknown>): CarriedFile[] {
  const paths = argsOf(command)
    .filter((a) => a.files)
    .flatMap((a) => (args[a.key] as string[] | undefined) ?? []);
  return paths.map((path) => {
    try {
      const { filename, mime, bytes } = readImageFile(resolve(cli.cwd, path));
      return { path, filename, mime, data: Buffer.from(bytes).toString("base64") };
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error), { exit: EXIT.usage, code: "USAGE" });
    }
  });
}
