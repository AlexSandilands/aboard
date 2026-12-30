import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BRAND,
  BRAND_REPOSITORY,
  type CortexUpdate,
  isPrereleaseVersion,
  isReleaseVersion,
  newestServerRelease,
  parseServerReleases,
  runnerInstallCommand,
  ServerRelease,
} from "@repo/contracts";
import { z } from "zod";
import type { Config } from "../config.ts";
import { track } from "./loopMonitor.ts";
import type { FetchFn } from "./t3/t3.ts";
import { messageOf, type Logger } from "./util.ts";

// Whether a newer version of Cortex is out (docs/features/cortex.md#new-versions): GitHub's list of releases, fetched
// once a day for the whole server and kept on disk, as the price list is (usage/modelPrices.ts). What is offered is
// worked out at each read, so an upgrade, a release's age and Insiders count at once. No page causes a request.

const RELEASES_URL = BRAND_REPOSITORY
  ? `https://api.github.com/repos/${BRAND_REPOSITORY.owner}/${BRAND_REPOSITORY.repo}/releases?per_page=100`
  : null;

/** After the start, which has enough to do. */
export const UPDATE_CHECK_DELAY_MS = 5 * 60_000;
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60_000;
/** At least this long after a failed fetch. */
const FLOOR_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
/** How often the timer checks whether the list is a day old; hourly, so a computer waking from sleep catches up. */
const CHECK_EVERY_MS = 60 * 60_000;

const CacheFile = z.object({ fetchedAt: z.iso.datetime(), releases: z.array(ServerRelease) });
type Kept = z.infer<typeof CacheFile>;

/** What the check knows; how an update goes is the updater's to say (updates/updater.ts). */
export type ReleaseCheck = Omit<CortexUpdate, "updatesItself" | "progress" | "outcome">;

export interface UpdateCheck {
  /** `insiders`: count pre-releases also when the running version isn't one. The sandbox's example is whole. */
  state(options?: { insiders?: boolean }): ReleaseCheck | CortexUpdate;
  /** Fetches when the list is a day old and this server may ask; calls already in flight are shared. */
  refresh(): Promise<void>;
  /** Resolves once no fetch is in flight. */
  settled(): Promise<void>;
  start(): void;
  stop(): void;
  /** The sandbox's: what to say instead; null says the truth again. */
  demo(update: CortexUpdate | null): void;
  /** The sandbox's example, or null. */
  example(): CortexUpdate | null;
}

export function createUpdateCheck(deps: {
  config: Pick<
    Config,
    "role" | "homeDir" | "pollers" | "demo" | "startedBy" | "serviceEnv" | "releaseUrl" | "hostPage" | "image"
  >;
  /** Whether the user lets it ask (Settings → Cortex, Check for new versions). */
  wanted: () => boolean;
  fetch: FetchFn;
  now: () => Date;
  log: Pick<Logger, "warn">;
  version?: string;
}): UpdateCheck {
  const { config, log, version = BRAND.version } = deps;
  const runBy = isReleaseVersion(version) ? (config.startedBy ?? "other") : "source";
  const cachePath = join(config.homeDir, "cortex-releases.json");
  const now = () => deps.now().getTime();
  // The desktop app updates its own Cortex and asks for itself, and a build from source has no version to compare.
  const asks = (): boolean =>
    config.role === "cortex" &&
    config.pollers &&
    !config.demo &&
    runBy !== "desktop" &&
    runBy !== "source" &&
    deps.wanted();

  /** Undefined until it is read from disk. */
  let kept: Kept | null | undefined;
  let failedAt: number | null = null;
  let inflight: Promise<void> | null = null;
  let demo: CortexUpdate | null = null;
  let first: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;

  const read = (): Kept | null => {
    if (kept !== undefined) return kept;
    try {
      kept = CacheFile.parse(JSON.parse(readFileSync(cachePath, "utf8")));
    } catch {
      // Missing or corrupt: the next fetch replaces it.
      kept = null;
    }
    return kept;
  };

  const write = (value: Kept): void => {
    const tmp = `${cachePath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(cachePath), { recursive: true });
      writeFileSync(tmp, JSON.stringify(value));
      renameSync(tmp, cachePath);
    } catch (error) {
      rmSync(tmp, { force: true });
      log.warn(`[updates] couldn't save the list of releases: ${messageOf(error)}`);
    }
  };

  const fetchNow = async (url: string): Promise<void> => {
    try {
      // Nothing here may say who asks: no token, version, id or address, and the same name from every Cortex.
      const res = await deps.fetch(url, {
        headers: { accept: "application/vnd.github+json", "user-agent": BRAND.id },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const releases = res.ok ? parseServerReleases(await res.json()) : null;
      if (!releases) throw new Error(`GitHub answered ${res.status}${res.ok ? " with no list of releases" : ""}`);
      kept = { fetchedAt: new Date(now()).toISOString(), releases };
      failedAt = null;
      write(kept);
    } catch (error) {
      // Said once, not each hour a server without the internet tries.
      if (failedAt === null) log.warn(`[updates] couldn't ask for new versions: ${messageOf(error)}`);
      failedAt = now();
    }
  };

  const refresh = (): Promise<void> => {
    if (inflight) return inflight;
    if (!RELEASES_URL || !asks()) return Promise.resolve();
    const list = read();
    const age = list ? now() - Date.parse(list.fetchedAt) : null;
    // A time ahead of the clock, which was set back since, says nothing about the list's age.
    if (age !== null && age >= 0 && age < UPDATE_CHECK_TTL_MS) return Promise.resolve();
    if (failedAt !== null && now() - failedAt < FLOOR_MS) return Promise.resolve();
    inflight = fetchNow(RELEASES_URL).finally(() => {
      inflight = null;
    });
    return inflight;
  };

  return {
    state({ insiders = false } = {}) {
      if (demo) return deps.wanted() ? demo : { ...demo, checkedAt: null, release: null, installCommand: null };
      const list = asks() ? read() : null;
      const release = newestServerRelease(list?.releases ?? [], {
        current: version,
        prereleases: insiders || isPrereleaseVersion(version),
        now: now(),
      });
      return {
        version,
        runBy,
        checkedAt: list?.fetchedAt ?? null,
        release,
        installCommand:
          release && runBy === "service"
            ? runnerInstallCommand(release.version, { baseUrl: config.releaseUrl, env: config.serviceEnv })
            : null,
        hostUrl: runBy === "railway" ? (config.hostPage ?? null) : null,
        image: config.image ? { version: config.image.version, volume: config.image.volume } : null,
      };
    },
    refresh,
    settled: () => inflight ?? Promise.resolve(),
    start() {
      if (timer) return;
      const tick = () => void track("new versions", refresh);
      first = setTimeout(tick, UPDATE_CHECK_DELAY_MS).unref();
      timer = setInterval(tick, CHECK_EVERY_MS).unref();
    },
    stop() {
      clearTimeout(first);
      clearInterval(timer);
      timer = undefined;
    },
    demo(update) {
      demo = update;
    },
    example: () => demo,
  };
}
