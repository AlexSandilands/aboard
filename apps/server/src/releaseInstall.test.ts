import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BRAND, SERVER_CHECKSUMS, SERVER_LAUNCHER_NAME, brandEnv, serverReleaseName } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installedVersion, releaseInstall, releasesIn } from "./releaseInstall.ts";
import { IMAGE_LEVEL_FILE, NeedsNewImageError } from "./updates/imageLevel.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OLD = "1.0.0";
const NEW = "1.1.0";
const nameOf = (version: string) => serverReleaseName(version, "linux-x64");

/** An install on `OLD`, and a release `NEW` to download whose launcher is `script`. */
function installed(script: string, probeMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-install-`));
  dirs.push(dir);
  const root = join(dir, "share");
  const release = (at: string, text: string) => {
    mkdirSync(join(at, "bin"), { recursive: true });
    writeFileSync(join(at, "bin", SERVER_LAUNCHER_NAME), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  };
  release(join(root, "releases", nameOf(OLD)), `echo ${OLD}`);
  symlinkSync(join("releases", nameOf(OLD)), join(root, "current"));

  const published = join(dir, "published");
  const pid = join(dir, "pid");
  const publish = (text: string) => {
    rmSync(published, { recursive: true, force: true });
    release(join(published, nameOf(NEW)), text.replaceAll("$PID_FILE", pid));
    const tarball = join(published, `${nameOf(NEW)}.tar.gz`);
    spawnSync("tar", ["-czf", tarball, "-C", published, nameOf(NEW)]);
    const sum = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    writeFileSync(join(published, SERVER_CHECKSUMS), `${sum}  ${nameOf(NEW)}.tar.gz\n`);
  };
  publish(script);
  const install = releaseInstall({
    env: {
      [brandEnv("LAUNCHER")]: join(root, "current", "bin", SERVER_LAUNCHER_NAME),
      [brandEnv("SERVICE")]: "1",
      [brandEnv("RELEASE_URL")]: pathToFileURL(published).href,
    },
    platform: "linux",
    arch: "x64",
    log: { warn() {} },
    ...(probeMs ? { probeMs } : {}),
  })!;
  const started = () => existsSync(pid) && readFileSync(pid, "utf8").endsWith("\n");
  const alive = () => {
    try {
      process.kill(Number(readFileSync(pid, "utf8")), 0);
      return true;
    } catch {
      return false;
    }
  };
  return {
    dir,
    published,
    install,
    publish,
    started,
    alive,
    here: () => existsSync(join(root, "releases", nameOf(NEW))),
  };
}

/** One that says nothing, with a program of its own that would go on after it. */
const HANGS = "sleep 60 & echo $! > $PID_FILE; wait";

describe.skipIf(process.platform === "win32")("putting a release in place", () => {
  it("downloads, checks and tries it", async () => {
    const { install, here } = installed(`echo ${NEW}`);
    await install.fetch(NEW);
    expect(here()).toBe(true);
  });

  it("makes the folder on a computer that has none, and says which version it put there", async () => {
    const { dir, published } = installed(`echo ${NEW}`);
    const root = join(dir, "new", "share");
    const env = { [brandEnv("RELEASE_URL")]: pathToFileURL(published).href };
    const first = releasesIn(root, { env, platform: "linux", arch: "x64", log: { warn() {} } })!;
    expect(await installedVersion(root)).toBeNull();
    await first.fetch(NEW);
    // Nothing runs it before it is pointed at.
    expect(await installedVersion(root)).toBeNull();
    first.pointAt(first.nameOf(NEW));
    expect(await installedVersion(root)).toBe(NEW);
    expect(releasesIn(root, { env, platform: "linux", arch: "riscv64" })).toBeNull();
  });

  it("leaves a release's own Node out in the image, runs it on this one, and refuses one that needs a newer image", async () => {
    const { dir } = installed("exit 1");
    const published = join(dir, "image");
    /** The release, whose launcher and Node can't run here. */
    const publish = (level: string | null) => {
      rmSync(published, { recursive: true, force: true });
      const folder = join(published, nameOf(NEW));
      mkdirSync(join(folder, "bin"), { recursive: true });
      mkdirSync(join(folder, "lib"));
      writeFileSync(join(folder, "bin", SERVER_LAUNCHER_NAME), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      writeFileSync(join(folder, "lib", "node"), "for another C library");
      writeFileSync(join(folder, "lib", "server.mjs"), `if (process.argv[2] === "--version") console.log("${NEW}");`);
      if (level !== null) writeFileSync(join(folder, IMAGE_LEVEL_FILE), level);
      const tarball = join(published, `${nameOf(NEW)}.tar.gz`);
      spawnSync("tar", ["-czf", tarball, "-C", published, nameOf(NEW)]);
      const sum = createHash("sha256").update(readFileSync(tarball)).digest("hex");
      writeFileSync(join(published, SERVER_CHECKSUMS), `${sum}  ${nameOf(NEW)}.tar.gz\n`);
    };
    const root = join(dir, "volume");
    const at = (...path: string[]) => join(root, "releases", nameOf(NEW), ...path);
    const install = releasesIn(root, {
      env: { [brandEnv("RELEASE_URL")]: pathToFileURL(published).href },
      platform: "linux",
      arch: "x64",
      log: { warn() {} },
      onImage: { level: 2 },
    })!;
    // One from before there were levels too: nobody knows what it needs.
    for (const level of ["3\n", null, "new"]) {
      publish(level);
      await expect(install.fetch(NEW)).rejects.toThrow(NeedsNewImageError);
      expect(existsSync(at())).toBe(false);
    }
    publish("2\n");
    await install.fetch(NEW);
    expect([existsSync(at("lib", "server.mjs")), existsSync(at("lib", "node"))]).toEqual([true, false]);
  });

  it("doesn't take one that can't say its version for none", async () => {
    const { dir } = installed(`echo ${NEW}`);
    const root = join(dir, "broken");
    const folder = join(root, "releases", "x", "bin");
    mkdirSync(folder, { recursive: true });
    symlinkSync(join(root, "releases", "x"), join(root, "current"));
    const says = (script: string) =>
      writeFileSync(join(folder, SERVER_LAUNCHER_NAME), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    says("echo no node >&2; exit 1");
    await expect(installedVersion(root)).rejects.toThrow("no node");
    says("echo hello");
    await expect(installedVersion(root)).rejects.toThrow('answered "hello"');
    says("exec sleep 60");
    await expect(installedVersion(root, 300)).rejects.toThrow("answer");
  });

  it("gives up on a release that never says its version, ends all it started and removes it", async () => {
    const { install, publish, started, alive, here } = installed(HANGS, 1_000);
    await expect(install.fetch(NEW)).rejects.toThrow("didn't answer in 1 seconds");
    expect(started()).toBe(true);
    await vi.waitFor(() => expect(alive()).toBe(false));
    expect(here()).toBe(false);
    publish(`echo ${NEW}`);
    await install.fetch(NEW);
    expect(here()).toBe(true);
  });

  it("ends what it runs when it is cancelled, before another try begins on the same release", async () => {
    // Hangs the first time it is run only.
    const { install, started, alive, here } = installed(`[ ! -f $PID_FILE ] || exec echo ${NEW}; ${HANGS}`);
    const cancel = new AbortController();
    const first = install.fetch(NEW, cancel.signal).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(started()).toBe(true), { timeout: 10_000 });
    cancel.abort();
    let over = false;
    const again = install.fetch(NEW).then(() => (over = true));
    expect(await first).toContain("cancelled");
    expect(over).toBe(false);
    await again;
    expect(alive()).toBe(false);
    expect(here()).toBe(true);
  });

  it("starts nothing for one that was cancelled before its turn", async () => {
    const { install, here } = installed(`echo ${NEW}`);
    await expect(install.fetch(NEW, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
    expect(here()).toBe(false);
  });
});
