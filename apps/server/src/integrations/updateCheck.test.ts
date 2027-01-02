import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv, SERVER_CHECKSUMS } from "@repo/contracts";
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

  it("names a release whose files aren't all there, and asks each hour until they are", async () => {
    const s = setup();
    const building = { assets: [{ name: "a.tar.gz" }] };
    s.respond = () => Response.json([release("1.7.0-rc.1", building), release("1.6.0", building)]);
    const check = s.make();
    check.start();
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_DELAY_MS);
    expect(check.state()).toMatchObject({ release: null, upcoming: { version: "1.6.0" } });
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(s.calls).toHaveLength(4);
    // Once a day again after that: the pre-release, which isn't for this Cortex, holds nothing up.
    s.respond = () => Response.json([release("1.7.0-rc.1", building), release("1.6.0")]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(check.state()).toMatchObject({ release: { version: "1.6.0" }, upcoming: null });
    await vi.advanceTimersByTimeAsync(20 * HOUR);
    expect(s.calls).toHaveLength(5);
    check.stop();
  });

  it("offers a release as soon as its files are all there, however new it is", async () => {
    const s = setup();
    const published = { published_at: new Date(T0).toISOString() };
    s.respond = () => Response.json([release("1.6.0", { ...published, assets: [] })]);
    const check = s.make();
    await check.askNow();
    expect(check.state()).toMatchObject({ release: null, upcoming: { version: "1.6.0" } });
    s.respond = () => Response.json([release("1.6.0", published)]);
    vi.setSystemTime(T0 + 5 * 60_000);
    await check.askNow();
    expect(check.state()).toMatchObject({ release: { version: "1.6.0" }, upcoming: null });
  });

  it("asks each hour about a pre-release too once an app with Insiders on has read it", async () => {
    const s = setup();
    s.respond = () => Response.json([release("1.6.0-rc.1", { assets: [] })]);
    const check = s.make();
    check.start();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(s.calls).toHaveLength(1);
    expect(check.state({ insiders: true }).upcoming?.version).toBe("1.6.0-rc.1");
    s.respond = () => Response.json([release("1.6.0-rc.1")]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(check.state({ insiders: true }).release?.version).toBe("1.6.0-rc.1");
    await vi.advanceTimersByTimeAsync(20 * HOUR);
    expect(s.calls).toHaveLength(2);
    check.stop();
  });

  it("asks each hour about a stable release that a newer, ready pre-release hides from Insiders", async () => {
    const s = setup();
    const rc = release("1.6.0-rc.1");
    s.respond = () => Response.json([rc, release("1.5.1", { assets: [] })]);
    const check = s.make();
    check.start();
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_DELAY_MS);
    expect(check.state({ insiders: true })).toMatchObject({ release: { version: "1.6.0-rc.1" }, upcoming: null });
    expect(check.state()).toMatchObject({ release: null, upcoming: { version: "1.5.1" } });
    s.respond = () => Response.json([rc, release("1.5.1")]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(check.state()).toMatchObject({ release: { version: "1.5.1" }, upcoming: null });
    check.stop();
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
