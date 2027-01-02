import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SERVER_CHECKSUMS,
  SERVER_LAUNCHER_NAME,
  brandEnv,
  isReleaseVersion,
  SERVER_NODE_FLAGS,
  serverPlatformOf,
  serverReleaseBaseUrl,
  serverReleaseName,
  type ServerPlatform,
} from "@repo/contracts";
import { flush, flushFolder } from "./durableFile.ts";
import { logInfo, type Logger } from "./integrations/util.ts";
import { NeedsNewImageError, runsOn } from "./updates/imageLevel.ts";

// The folder the install script puts releases in, `<root>/releases/<release>`, and `<root>/current`, which points at the
// one the service starts. A runner's update (fleet/runner/selfUpdate.ts), Cortex's (updates/) and the desktop app's switch
// (osService/keepConnected.ts) all put a release in place through it. The image does too, on its volume (updates/image.ts).

export interface ReleaseInstallDeps {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  fetch?: typeof fetch;
  /** How long a new release may take to say its version. */
  probeMs?: number;
  log?: Logger;
  /**
   * In the image (ADR 0060): a release runs on the image's Node, as its own is for another C library, so that is left out;
   * and `fetch` refuses one that needs more than an image of this level has.
   */
  onImage?: { level: number };
}

export interface ReleaseInstall {
  root: string;
  platform: ServerPlatform;
  /** The folder in `releases/` that holds `version`. */
  nameOf(version: string): string;
  /**
   * Puts `version` in its folder, unless it is there already: downloaded, checked against its checksum, unpacked, and run
   * once with `--version`. It is on the disk by then, so a power cut can't leave `current` at half a release. Nothing
   * points at it yet. One that doesn't answer in time is removed, for the next try to download it afresh. `signal` ends
   * it, with whatever it runs; one asked for meanwhile begins once the one before has ended. Rejects with a
   * `NeedsNewImageError` for one this image can't start.
   */
  fetch(version: string, signal?: AbortSignal): Promise<void>;
  /** Points `current` at a release that is in its folder. */
  pointAt: (release: string) => void;
  /** Removes every release but these. */
  keepOnly(releases: readonly string[]): void;
}

/** Loading the whole server for `--version` takes a second or two; a slow or busy computer gets a lot more. */
const PROBE_MS = 60_000;

/** Runs a program to its end; rejects when it fails, takes too long or is ended, once it is gone. Returns its stdout. */
const execFile = (exe: string, args: string[], signal?: AbortSignal, timeoutMs?: number): Promise<string> =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // Its own group, so what it started itself is ended with it.
    const child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let ended: Error | null = null;
    const end = (why: Error) => {
      ended ??= why;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Gone already, or it never started: its own events say so.
      }
    };
    const onAbort = () => end(new Error(`${basename(exe)} was cancelled`));
    signal?.addEventListener("abort", onAbort, { once: true });
    const late = timeoutMs
      ? setTimeout(() => end(new Error(`${basename(exe)} didn't answer in ${timeoutMs / 1000} seconds`)), timeoutMs)
      : null;
    const over = () => {
      signal?.removeEventListener("abort", onAbort);
      if (late) clearTimeout(late);
    };
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => {
      over();
      reject(error);
    });
    child.once("close", (code) => {
      over();
      if (ended) reject(ended);
      else if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `${basename(exe)} exited with ${code}`));
    });
  });

/**
 * Where the install script put this server: `<root>/releases/<release>/bin/<launcher>`, run through `<root>/current`.
 * Null for one unpacked by hand, which has no `current` to repoint.
 */
export function installRoot(launcher: string | undefined): string | null {
  if (!launcher) return null;
  try {
    const releases = dirname(dirname(dirname(realpathSync(launcher))));
    const root = dirname(releases);
    if (basename(releases) !== "releases") return null;
    return lstatSync(join(root, "current")).isSymbolicLink() ? root : null;
  } catch {
    return null;
  }
}

/**
 * The version of the release `current` points at, asked of its launcher; null when none is installed. Rejects when one is
 * and doesn't say: it may be newer than what a caller would put in its place.
 */
export async function installedVersion(root: string, probeMs = PROBE_MS): Promise<string | null> {
  const launcher = join(root, "current", "bin", SERVER_LAUNCHER_NAME);
  if (!existsSync(launcher)) return null;
  const said = (await execFile(launcher, ["--version"], undefined, probeMs)).trim();
  if (!isReleaseVersion(said)) throw new Error(`${basename(launcher)} answered "${said.slice(0, 80)}"`);
  return said;
}

/** This server's install, or null where it can't put a release in place: not from the install script, or no service. */
/**
 * Whether an update failed as its release had no checksums yet, which go up last (docs/features/releases.md). It is read
 * from the sentence `download` writes, as that is all a runner of an older version reports.
 */
export const failedBeforeReady = (error: string | null): boolean =>
  error?.includes(`${SERVER_CHECKSUMS} answered 404`) ?? false;

export function releaseInstall(deps: ReleaseInstallDeps = {}): ReleaseInstall | null {
  const env = deps.env ?? process.env;
  const root = installRoot(env[brandEnv("LAUNCHER")]);
  // The marker `service install` puts in the service: without a service, exiting would just stop the server.
  return root && env[brandEnv("SERVICE")] === "1" ? releasesIn(root, deps) : null;
}

/**
 * The releases in `root`, which needn't be there yet: the desktop app makes it, for the background service it switches on
 * (osService/keepConnected.ts). Null when there is no release for this computer.
 */
export function releasesIn(root: string, deps: ReleaseInstallDeps = {}): ReleaseInstall | null {
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetch ?? fetch;
  const log = deps.log ?? console;
  const known = serverPlatformOf(deps.platform ?? process.platform, deps.arch ?? process.arch);
  if (!known) return null;
  // Named again for the functions below, which may be called at any time and so know nothing of that check.
  const platform: ServerPlatform = known;
  const releases = join(root, "releases");

  /** The folder `current` points at; null for a first install, which has none. */
  function currentRelease(): string | null {
    try {
      return realpathSync(join(root, "current"));
    } catch {
      return null;
    }
  }

  async function download(url: string, signal?: AbortSignal): Promise<Buffer> {
    // A folder of release files, for trying an update without publishing one.
    if (url.startsWith("file:")) return readFileSync(fileURLToPath(url));
    const res = await fetchFn(url, { redirect: "follow", ...(signal ? { signal } : {}) });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async function fetchRelease(version: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const name = serverReleaseName(version, platform);
    const dest = join(releases, name);
    const launcher = join(dest, "bin", SERVER_LAUNCHER_NAME);
    if (existsSync(launcher)) logInfo(log, "update", `${name} is here already`);
    else {
      const base = env[brandEnv("RELEASE_URL")] || serverReleaseBaseUrl(version);
      if (!base) throw new Error("There is nowhere to download releases from");
      logInfo(log, "update", `downloading ${name} from ${base}`);
      const sums = (await download(`${base}/${SERVER_CHECKSUMS}`, signal)).toString("utf8");
      const expected = sums
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/))
        .find(([, file]) => file === `${name}.tar.gz`)?.[0];
      if (!expected) throw new Error(`The release's checksums don't list ${name}.tar.gz`);
      const tarball = await download(`${base}/${name}.tar.gz`, signal);
      const actual = createHash("sha256").update(tarball).digest("hex");
      if (actual !== expected.toLowerCase()) {
        throw new Error(`The download doesn't match its checksum (${actual}, not ${expected})`);
      }
      const tmp = join(releases, `.download.${randomUUID()}`);
      mkdirSync(tmp, { recursive: true });
      try {
        writeFileSync(join(tmp, `${name}.tar.gz`), tarball);
        const without = deps.onImage ? ["--exclude", `${name}/lib/node`] : [];
        await execFile("tar", ["-xzf", join(tmp, `${name}.tar.gz`), "-C", tmp, ...without], signal);
        rmSync(dest, { recursive: true, force: true });
        renameSync(join(tmp, name), dest);
        logInfo(log, "update", `${name} downloaded, checked against its checksum and unpacked`);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    // Run once before anything points at it: a release that can't start here is found now, not by the service.
    try {
      if (deps.onImage && !runsOn(deps.onImage.level, dest)) {
        throw new NeedsNewImageError(`Version ${version} needs a new image: this one hasn't got all it uses`);
      }
      const [exe, args] = deps.onImage
        ? [process.execPath, [...SERVER_NODE_FLAGS, join(dest, "lib", "server.mjs")]]
        : [launcher, []];
      const reported = (await execFile(exe, [...args, "--version"], signal, deps.probeMs ?? PROBE_MS)).trim();
      if (reported !== version) throw new Error(`The release says it is version ${reported || "?"}, not ${version}`);
    } catch (error) {
      // Cancelled, it says nothing of the release.
      if (signal?.aborted) throw error;
      if (currentRelease() !== realpathSync(dest)) rmSync(dest, { recursive: true, force: true });
      throw error;
    }
    signal?.throwIfAborted();
    // Also one that was here already: whoever put it there may just have done so.
    await flushFolder(dest);
    flush(releases);
    logInfo(log, "update", `${name} started with --version`);
  }

  /** One at a time: two would replace the same folder under each other. */
  let fetching: Promise<void> = Promise.resolve();

  return {
    root,
    platform,
    nameOf: (version) => serverReleaseName(version, platform),

    fetch(version, signal) {
      const next = fetching.then(() => fetchRelease(version, signal));
      fetching = next.catch(() => {});
      return next;
    },

    pointAt(release) {
      // Made beside `current` and moved over it, so there is never a moment without one.
      const next = join(root, `current.${randomUUID()}`);
      symlinkSync(join("releases", release), next);
      renameSync(next, join(root, "current"));
      // On the disk before anything goes by it: an update's next step depends on it after a power cut (ADR 0057).
      flush(root);
      logInfo(log, "update", `${release} is now current`);
    },

    keepOnly(kept) {
      const keep = new Set(kept);
      for (const entry of readdirSync(releases)) {
        if (!keep.has(entry)) rmSync(join(releases, entry), { recursive: true, force: true });
      }
    },
  };
}
