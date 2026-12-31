import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { BRAND, originAddressOf, withoutRepositoryLogins, type CarriedFile, type Command } from "@repo/contracts";
import { readImageFile } from "@repo/server/image-file";
import { argsOf, parse, withTexts, type Globals, type TextSource } from "./args.ts";
import { CliError, EXIT, usageError, type Cli, type ExitCode } from "./cli.ts";
import { createClient } from "./client.ts";
import { complete, COMPLETE } from "./completion.ts";
import { sendBoardFile } from "./boardFile.ts";
import { reasonOf } from "./files.ts";
import { follow } from "./follow.ts";
import { commandHelp, described, generalHelp, groupHelp } from "./help.ts";
import { OWN } from "./onThisComputer.ts";
import { findTarget, type Asked } from "./target.ts";

/** The longest text a file may hold, far above any plan or transcript. */
const MAX_TEXT_FILE = 2 * 1024 * 1024;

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
      cli.out(groupHelp(parsed.words));
      return EXIT.done;
    }
    if (globals.help) {
      cli.out(json ? JSON.stringify(described(parsed.command), null, 2) : commandHelp(parsed.command));
      return EXIT.done;
    }
    const { command, texts } = parsed;
    const args = texts.length > 0 ? withTexts(command, parsed.args, await readTexts(cli, command, texts)) : parsed.args;
    return await start(cli, command, args, globals);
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
  const saveTo = argsOf(command).find((a) => a.saveTo);
  const { [saveTo?.key ?? ""]: path, ...asks } = await withFolder(cli, command, withoutRepositoryLogins(args));
  const target = await findTarget(cli, asked);
  const client = createClient(cli, target);
  const upload = argsOf(command).find((a) => a.upload);
  // Sent before the command is: a yes is for what is in the file.
  const sent = upload ? { [upload.key]: await sendBoardFile(cli, client, asks[upload.key] as string) } : {};
  const reply = await client.run({
    command: command.name,
    args: { ...asks, ...sent },
    ...(globals.board === undefined ? {} : { board: globals.board }),
    ...(files.length > 0 ? { files } : {}),
    ...(globals.wait ? {} : { wait: false }),
    ...(globals.saidYes ? { saidYes: true } : {}),
  });
  return follow(cli, client, target, reply, {
    ...globals,
    ...(saveTo?.saveTo === true ? { keep: (data: unknown) => saveFile(cli, data, path as string | undefined) } : {}),
    ...(path === undefined ? {} : { output: path as string }),
  });
}

/** The texts that come from a file or the standard input. */
async function readTexts(cli: Cli, command: Command, texts: readonly TextSource[]) {
  const read: Array<{ key: string; text: string }> = [];
  for (const { key, path } of texts) {
    if (path === null) {
      read.push({ key, text: (await cli.stdin()).trimEnd() });
      continue;
    }
    try {
      const file = resolve(cli.cwd, path);
      if (statSync(file).size > MAX_TEXT_FILE) {
        throw usageError(`${path} is too long for \`${command.name}\`: over ${MAX_TEXT_FILE / 1024 / 1024} MB`);
      }
      read.push({
        key,
        text: readFileSync(file, "utf8")
          .replace(/^\uFEFF/, "")
          .trimEnd(),
      });
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw usageError(`Can't read ${path}: ${reasonOf(error)}`);
    }
  }
  return read;
}

/**
 * Names the project by the repository of the folder this runs in, where a command wants one and none was typed. Only its
 * address is sent, never a login that is in the remote.
 */
async function withFolder(cli: Cli, command: Command, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const key = Object.keys(command.flags ?? {}).find((name) => command.flags![name]?.folder);
  if (!key || args[key] !== undefined || args.projectId !== undefined || args.general === true) return args;
  const origin = await cli.gitOrigin(cli.cwd);
  const address = origin === null ? null : originAddressOf(origin);
  if (address) return { ...args, [key]: address };
  const name = argsOf(command);
  const ways = name.some((a) => a.key === key)
    ? "Name the repository by its address"
    : `Name the project with --project${name.some((a) => a.key === "general") ? ", or pass --general for work that belongs to no repository" : ""}`;
  throw usageError(
    `${origin === null ? "This folder is in no repository with a remote called origin" : "This folder's origin is no address on a server"}. ${ways}`,
  );
}

/** Saves the file a command gave, and gives its data without what is in the file. Never over one that is there. */
function saveFile(cli: Cli, data: unknown, to: string | undefined): { data: unknown; text: string } {
  const { file, ...rest } = data as { file: { filename: string; data: string } };
  // Its name is what somebody called it: only the last part, so it can't lead to another folder.
  const own = basename(file.filename.replaceAll("\\", "/")) || "image";
  let path = resolve(cli.cwd, to ?? own);
  try {
    if (to !== undefined && statSync(path, { throwIfNoEntry: false })?.isDirectory()) path = join(path, own);
    writeFileSync(path, Buffer.from(file.data, "base64"), { flag: "wx" });
  } catch (error) {
    throw new CliError(`Can't save ${path}: ${reasonOf(error)}. Give another name with --output`);
  }
  return { data: { ...rest, savedTo: path }, text: `Saved ${path}` };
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
