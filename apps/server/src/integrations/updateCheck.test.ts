import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv, RELEASE_SETTLES_MS, SERVER_CHECKSUMS } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.ts";
import { createUpdateCheck, UPDATE_CHECK_DELAY_MS, UPDATE_CHECK_TTL_MS } from "./updateCheck.ts";

const T0 = Date.parse("2026-11-11T09:00:00Z");
const HOUR = 60 * 60_000;

const release = (version: string, fields: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`,
  body: "Long notes, which aren't kept.",
  draft: false,
  prerelease: version.includes("-"),
  published_at: new Date(T0 - 24 * HOUR).toISOString(),
  html_url: `https://github.com/o/r/releases/tag/v${version}`,
  assets: [{ name: SERVER_CHECKSUMS }],
  ...fields,
});

const dirs: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(config: Partial<Config> = {}, given: { version?: string } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), `${BRAND.id}-updates-`));
  dirs.push(homeDir);
  const self = {
    calls: [] as Array<{ url: string; init: RequestInit | undefined }>,
    warnings: [] as string[],
    wanted: true,
    respond: (): Response => Response.json([release("1.6.0"), release("1.5.0")]),
    cachePath: join(homeDir, "cortex-releases.json"),
    /** The server as it starts, again on the same data dir when called again. */
    make: (version = given.version ?? "1.5.0") =>
      createUpdateCheck({
        config: { role: "cortex", homeDir, pollers: true, startedBy: "docker", ...config },
        wanted: () => self.wanted,
        fetch: (url, init) => {
          self.calls.push({ url: url, init });
          return new Promise((resolve) => resolve(self.respond()));
        },
        now: () => new Date(),
        log: { warn: (line: string) => self.warnings.push(line) },
        version,
      }),
  };
  return self;
}

describe("the check for new versions", () => {
  it("asks a few minutes after the start, then once a day", async () => {
    const s = setup();
    const check = s.make();
    check.start();
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_DELAY_MS - 1);
    expect(s.calls).toHaveLength(0);
    expect(check.state()).toMatchObject({ version: "1.5.0", runBy: "docker", checkedAt: null, release: null });
    await vi.advanceTimersByTimeAsync(1);
    expect(s.calls).toHaveLength(1);
    expect(check.state()).toEqual({
      version: "1.5.0",
      runBy: "docker",
      checkedAt: new Date(T0 + UPDATE_CHECK_DELAY_MS).toISOString(),
      release: {
        version: "1.6.0",
        prerelease: false,
        url: "https://github.com/o/r/releases/tag/v1.6.0",
        publishedAt: new Date(T0 - 24 * HOUR).toISOString(),
      },
      upcoming: null,
      installCommand: null,
      hostUrl: null,
      image: null,
    });
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    expect(s.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(s.calls).toHaveLength(2);
    check.stop();
    await vi.advanceTimersByTimeAsync(3 * UPDATE_CHECK_TTL_MS);
    expect(s.calls).toHaveLength(2);
  });

  it("keeps the list through a restart, and has nothing left to say after the upgrade", async () => {
    const s = setup();
    await s.make().refresh();
    // Only what is read from it is kept, not the notes.
    expect(readFileSync(s.cachePath, "utf8")).not.toContain("Long notes");

    const again = s.make();
    again.start();
    expect(again.state().release?.version).toBe("1.6.0");
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(s.calls).toHaveLength(1);
    again.stop();
    expect(s.make("1.6.0").state()).toMatchObject({ version: "1.6.0", release: null });
  });

  it("asks again when the list kept can't be read", async () => {
    const s = setup();
    writeFileSync(s.cachePath, "{");
    const check = s.make();
    expect(check.state().checkedAt).toBeNull();
    await check.refresh();
    expect(check.state().release?.version).toBe("1.6.0");
  });

  it("offers a pre-release only on one, or to an app with Insiders on", async () => {
    const s = setup();
    s.respond = () => Response.json([release("1.6.0-rc.2"), release("1.5.0")]);
    const check = s.make();
    await check.refresh();
    expect(check.state().release).toBeNull();
    expect(check.state({ insiders: true }).release).toMatchObject({ version: "1.6.0-rc.2", prerelease: true });
    expect(s.make("1.6.0-rc.1").state().release?.version).toBe("1.6.0-rc.2");
  });

  it("offers a release two hours after it was published, without asking again", async () => {
    const s = setup();
    s.respond = () => Response.json([release("1.6.0", { published_at: new Date(T0).toISOString() })]);
    const check = s.make();
    await check.refresh();
    vi.setSystemTime(T0 + RELEASE_SETTLES_MS - 1);
    expect(check.state()).toMatchObject({
      release: null,
      upcoming: { version: "1.6.0", installableAt: new Date(T0 + RELEASE_SETTLES_MS).toISOString() },
    });
    vi.setSystemTime(T0 + RELEASE_SETTLES_MS);
    expect(check.state()).toMatchObject({ release: { version: "1.6.0" }, upcoming: null });
    expect(s.calls).toHaveLength(1);
  });

  it("passes over a release without its server files until the next day's list has them", async () => {
    const s = setup();
    s.respond = () => Response.json([release("1.6.0", { assets: [{ name: "a.tar.gz" }] })]);
    const check = s.make();
    await check.refresh();
    expect(check.state().release).toBeNull();
    s.respond = () => Response.json([release("1.6.0")]);
    vi.setSystemTime(T0 + UPDATE_CHECK_TTL_MS);
    await check.refresh();
    expect(check.state().release?.version).toBe("1.6.0");
  });

  it("asks at once when told to, however fresh the answer is, and at most once a minute", async () => {
    const s = setup();
    const check = s.make();
    await check.refresh();
    s.respond = () => Response.json([release("1.7.0")]);
    // The answer of a moment ago is as good as a new one.
    vi.setSystemTime(T0 + 59_000);
    expect(await check.askNow()).toBe(true);
    // A restart doesn't make it ask sooner.
    expect(await s.make().askNow()).toBe(true);
    expect(s.calls).toHaveLength(1);
    vi.setSystemTime(T0 + 60_000);
    expect(await check.askNow()).toBe(true);
    expect(s.calls).toHaveLength(2);
    expect(check.state()).toMatchObject({
      checkedAt: new Date(T0 + 60_000).toISOString(),
      release: { version: "1.7.0" },
    });
    // The check by itself stays once a day.
    vi.setSystemTime(T0 + 2 * HOUR);
    await check.refresh();
    expect(s.calls).toHaveLength(2);
  });

  it("shares a request in flight with whoever asks meanwhile", async () => {
    const s = setup();
    const check = s.make();
    expect(await Promise.all([check.refresh(), check.askNow(), check.askNow()])).toEqual([undefined, true, true]);
    expect(s.calls).toHaveLength(1);
  });

  it("says when GitHub doesn't answer, keeps the last answer, and leaves it alone for a minute", async () => {
    const s = setup();
    const check = s.make();
    await check.refresh();
    const before = check.state();
    s.respond = () => Response.json({ message: "API rate limit exceeded" }, { status: 403 });
    vi.setSystemTime(T0 + HOUR);
    expect(await check.askNow()).toBe(false);
    expect(await check.askNow()).toBe(false);
    expect(s.calls).toHaveLength(2);
    expect(check.state()).toEqual(before);
    s.respond = () => Response.json([release("1.7.0")]);
    vi.setSystemTime(T0 + HOUR + 60_000);
    // The daily check is no sooner for it.
    await check.refresh();
    expect(s.calls).toHaveLength(2);
    expect(await check.askNow()).toBe(true);
    expect(check.state().release?.version).toBe("1.7.0");
  });

  it.each([
    ["a refusal", () => Response.json({ message: "API rate limit exceeded" }, { status: 403 })],
    ["an answer that is no list", () => Response.json({})],
    [
      "being offline",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("keeps what it has through %s, and says so once", async (_what, fail) => {
    const s = setup();
    const check = s.make();
    await check.refresh();
    const before = check.state();
    s.respond = fail;
    check.start();
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_TTL_MS + 5 * HOUR);
    // Hourly while it fails.
    expect(s.calls.length).toBeGreaterThan(4);
    expect(check.state()).toEqual(before);
    expect(s.warnings).toHaveLength(1);
    s.respond = () => Response.json([release("1.7.0")]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(check.state().release?.version).toBe("1.7.0");
    check.stop();
  });

  it("neither asks nor says anything while it is switched off", async () => {
    const s = setup();
    const check = s.make();
    await check.refresh();
    s.wanted = false;
    vi.setSystemTime(T0 + 2 * UPDATE_CHECK_TTL_MS);
    await check.refresh();
    await check.askNow();
    expect(s.calls).toHaveLength(1);
    expect(check.state()).toMatchObject({ checkedAt: null, release: null });
  });

  it("says which version the image is, whichever runs, and whether it has a volume", () => {
    const image = { version: "1.4.0", level: 1, volume: true };
    expect(setup({ image }).make().state()).toMatchObject({
      version: "1.5.0",
      image: { version: "1.4.0", volume: true },
    });
  });

  it("gives the service the command that installs the version and keeps its settings", async () => {
    const serviceEnv = { [brandEnv("CORTEX_PORT")]: "4500", [brandEnv("CORTEX_HOME")]: "/srv/my boards" };
    const s = setup({ startedBy: "service", serviceEnv });
    const check = s.make();
    await check.refresh();
    expect(check.state().installCommand).toMatch(
      new RegExp(
        `^curl -fsSL https://\\S+/v1\\.6\\.0/install-runner\\.sh \\| ${brandEnv("CORTEX_PORT")}=4500 ` +
          `${brandEnv("CORTEX_HOME")}='/srv/my boards' sh$`,
      ),
    );
  });
});

describe("what the request says", () => {
  it("carries nothing about the user or this Cortex", async () => {
    const s = setup({ startedBy: "service", serviceEnv: { [brandEnv("HOME")]: "/home/kay/boards" } });
    await s.make().refresh();
    await s.make("1.5.0-rc.3").refresh();
    const [{ url, init }] = s.calls as [(typeof s.calls)[number]];
    expect(url).toMatch(/^https:\/\/api\.github\.com\/repos\/[\w-]+\/[\w-]+\/releases\?per_page=100$/);
    const { signal: _signal, ...sent } = init!;
    // All of it: a header added here has to be the same from every Cortex.
    expect(sent).toEqual({ headers: { accept: "application/vnd.github+json", "user-agent": BRAND.id } });
  });

  it.each<[string, Partial<Config>, string]>([
    ["the sandbox", { demo: true }, "1.5.0"],
    ["a server with its pollers off", { pollers: false }, "1.5.0"],
    ["a runner", { role: "runner" }, "1.5.0"],
    ["the desktop app's Cortex", { startedBy: "desktop" }, "1.5.0"],
    ["a build from source", {}, "0.0.0"],
  ])("is never sent by %s", async (_who, config, version) => {
    const s = setup(config, { version });
    const check = s.make();
    check.start();
    await vi.advanceTimersByTimeAsync(3 * UPDATE_CHECK_TTL_MS);
    await check.refresh();
    await check.askNow();
    check.stop();
    expect(s.calls).toHaveLength(0);
    expect(check.state()).toMatchObject({ checkedAt: null, release: null });
  });
});
