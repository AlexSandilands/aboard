import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAND, Health } from "@repo/contracts";
import { z } from "zod";

// A running server records where it listens in its data dir, so tools that must not run beside it (a restore,
// which swaps the database file) can find out whether one is using this data dir, whatever port it chose.

const SERVER_FILE = "server.json";
const ServerFile = z.object({
  pid: z.number(),
  url: z.string(),
  /** Where browsers open it, when that isn't `url`: a cloud server's public address, for a setup link to name. */
  publicUrl: z.string().optional(),
});

export function writeServerFile(homeDir: string, url: string, publicUrl?: string): void {
  writeFileSync(join(homeDir, SERVER_FILE), `${JSON.stringify({ pid: process.pid, url, publicUrl })}\n`);
}

/** The address browsers open the server on `homeDir` at, as it last wrote it; null when it wrote none. Not checked. */
export function recordedPublicUrl(homeDir: string): string | null {
  try {
    const file = ServerFile.parse(JSON.parse(readFileSync(join(homeDir, SERVER_FILE), "utf8")));
    return file.publicUrl ?? null;
  } catch {
    return null;
  }
}

/** Removes the file if this process wrote it (another server may have started on the data dir since). */
export function removeServerFile(homeDir: string): void {
  const path = join(homeDir, SERVER_FILE);
  try {
    if (ServerFile.parse(JSON.parse(readFileSync(path, "utf8"))).pid === process.pid) rmSync(path);
  } catch {
    // Missing or unreadable: nothing of ours to remove.
  }
}

/** The port in `homeDir`'s server file, as the server there last wrote it; null when there is none. Not checked. */
export function recordedServerPort(homeDir: string): number | null {
  try {
    const port = Number(
      new URL(ServerFile.parse(JSON.parse(readFileSync(join(homeDir, SERVER_FILE), "utf8"))).url).port,
    );
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

/** The URL of a server that is running on `homeDir`, or null. A file left by a crashed server doesn't count. */
export async function runningServerUrl(homeDir: string): Promise<string | null> {
  return (await runningServer(homeDir))?.url ?? null;
}

/** The server running on `homeDir` and what its health says, or null. */
export async function runningServer(homeDir: string): Promise<{ url: string; health: Health } | null> {
  let url: string;
  try {
    url = ServerFile.parse(JSON.parse(readFileSync(join(homeDir, SERVER_FILE), "utf8"))).url;
  } catch {
    return null;
  }
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
    const health = Health.safeParse(await res.json());
    return health.success && health.data.id === BRAND.id ? { url, health: health.data } : null;
  } catch {
    return null;
  }
}
