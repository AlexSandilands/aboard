import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, linkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileProblem, partRange, readBoardFileHeader, sizeLine, uploadParts } from "@repo/contracts";
import { CliError, EXIT, usageError, type Cli } from "./cli.ts";
import { isAway, type Client } from "./client.ts";
import { reasonOf } from "./files.ts";

// Files of any size, which go beside a command (docs/features/cli.md#files): one that is sent in parts before the
// command that names it, and one that is fetched from a command once that is done.

/** Says how far a long one has got at most this often. */
const SAY_EVERY_MS = 5_000;

/** `100` once it is all there, else the whole percent it is past. */
const percent = (fraction: number): string => `${Math.floor(fraction * 100)}%`;

/** Sends the board file at `path` ahead, and gives the id to name it by. What is no board file is refused before that. */
export async function sendBoardFile(cli: Cli, client: Client, path: string): Promise<string> {
  const from = resolve(cli.cwd, path);
  const file = await open(from, "r").catch((error: unknown) => {
    throw usageError(`Can't read ${path}: ${reasonOf(error)}`);
  });
  try {
    const stat = await file.stat();
    if (stat.isDirectory()) throw usageError(`Can't read ${path}: it is a folder`);
    const { size } = stat;
    const problem = fileProblem({ name: from, size });
    if (problem) throw usageError(`${path}: ${problem}`);
    const read = async (start: number, end: number): Promise<Uint8Array<ArrayBuffer>> => {
      const bytes = Buffer.alloc(end - start);
      let got = 0;
      while (got < bytes.length) {
        const { bytesRead } = await file.read(bytes, got, bytes.length - got, start + got);
        if (bytesRead === 0) throw new CliError(`${path} got shorter while it was read`);
        got += bytesRead;
      }
      return bytes;
    };
    await readBoardFileHeader({ size, read, text: (blocks) => Buffer.concat(blocks).toString("utf8") }).catch(
      (error: unknown) => {
        throw error instanceof CliError ? error : usageError(`${path}: ${reasonOf(error)}`);
      },
    );
    const upload = await client.startFile({ bytes: size, name: basename(from).slice(0, 300) });
    let said = Date.now();
    await uploadParts({
      missing: upload.missing,
      send: async (index) => {
        const { start, end } = partRange(index, size);
        await client.sendPart(upload.id, index, await read(start, end));
      },
      refused: (error) => !isAway(error),
      onProgress: (fraction) => {
        if (fraction < 1 && Date.now() - said < SAY_EVERY_MS) return;
        // One that is there at once needs no word.
        if (fraction === 1 && upload.parts === 1) return;
        said = Date.now();
        cli.say(`Sent ${percent(fraction)} of ${sizeLine(size)}`);
      },
      signal: cli.interrupted,
    }).catch((error: unknown) => {
      if (!cli.interrupted.aborted) throw error;
      throw new CliError("Stopped while the file was sent. Nothing was added", {
        exit: EXIT.interrupted,
        code: "INTERRUPTED",
      });
    });
    return upload.id;
  } finally {
    await file.close();
  }
}

const isThere = (): Error => Object.assign(new Error("there is a file of that name already"), { code: "EEXIST" });

/** Gives the whole file at `from` its own name, unless that is taken, also at the last moment. `link`: for tests. */
export function publish(from: string, path: string, link: typeof linkSync = linkSync): void {
  try {
    // A rename would take the place of one that came meanwhile. A link never does.
    link(from, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    // Some disks have no links, such as a memory stick's. There an empty file takes the name first, which fails when there
    // is one, so what the rename replaces is that empty file.
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    try {
      renameSync(from, path);
    } catch (failure) {
      rmSync(path, { force: true });
      throw failure;
    }
    return;
  }
  rmSync(from, { force: true });
}

/**
 * Saves the file the run `id` gave, and says where. Never over one that is there, and never a part of it: it comes under
 * another name beside it, which is what a terminal that is killed meanwhile leaves.
 */
export async function saveDownload(cli: Cli, client: Client, id: string, to: string | undefined): Promise<string> {
  const { name, bytes, body } = await client.download(id);
  let path = resolve(cli.cwd, to ?? name);
  let partial: string | null = null;
  try {
    if (to !== undefined && statSync(path, { throwIfNoEntry: false })?.isDirectory()) path = join(path, name);
    if (existsSync(path)) throw isThere();
    partial = join(dirname(path), `.${basename(path).slice(0, 100)}.${randomUUID()}.part`);
    // Whoever reads it reads the whole board, so it is this user's alone.
    const file = createWriteStream(partial, { flags: "wx", mode: 0o600 });
    let got = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        got += chunk.length;
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(body), counted, file, { signal: cli.interrupted });
    if (bytes !== null && got !== bytes) throw new Error("the connection closed before all of it had come");
    publish(partial, path);
    return path;
  } catch (error) {
    if (partial) rmSync(partial, { force: true });
    if (cli.interrupted.aborted) {
      throw new CliError("Stopped before the file was saved", { exit: EXIT.interrupted, code: "INTERRUPTED" });
    }
    throw new CliError(
      `Can't save ${path}: ${reasonOf(error)}. The file can be fetched again for an hour with \`requests wait ${id}\`, and --output gives it another name`,
    );
  }
}
