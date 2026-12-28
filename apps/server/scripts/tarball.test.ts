import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  SERVER_LAUNCHER_NAME as LAUNCHER_NAME,
  SERVER_NODE_FLAGS,
  brandEnv,
  serverReleaseName,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { TRIAL_FILE, TRIAL_START, TRIAL_STARTS } from "../src/updates/trial.ts";
import { launcherScript } from "./tarball.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("server tarball", () => {
  it("names the release folder after the brand, version and platform", () => {
    expect(serverReleaseName("1.4.2", "linux-arm64")).toBe(`${BRAND.id}-server-1.4.2-linux-arm64`);
  });

  // The launcher is a POSIX shell script; there's no Windows release.
  it.skipIf(process.platform === "win32")(
    "runs lib/node on lib/server.mjs through a symlink, passing its own path and the arguments",
    () => {
      const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-launcher-`));
      dirs.push(dir);
      const release = join(dir, "release");
      mkdirSync(join(release, "bin"), { recursive: true });
      mkdirSync(join(release, "lib"));
      writeFileSync(join(release, "bin", LAUNCHER_NAME), launcherScript(), { mode: 0o755 });
      // A stand-in Node that prints what it was given.
      const env = brandEnv("LAUNCHER");
      writeFileSync(join(release, "lib", "node"), `#!/bin/sh\necho "$1|$2|$3|$\{${env}}|$NODE_NO_WARNINGS"\n`, {
        mode: 0o755,
      });
      mkdirSync(join(dir, "bin"));
      const link = join(dir, "bin", LAUNCHER_NAME);
      symlinkSync(join(release, "bin", LAUNCHER_NAME), link);

      const out = spawnSync(link, ["--runner"], { encoding: "utf8", env: { PATH: process.env.PATH } });
      expect(out.status).toBe(0);
      const [flag, script, arg, launcher, warnings] = out.stdout.trim().split("|");
      expect([flag]).toEqual(SERVER_NODE_FLAGS);
      expect(script).toMatch(/release\/lib\/server\.mjs$/);
      expect(arg).toBe("--runner");
      // The symlink, not the file behind it: a service keeps the stable path.
      expect(launcher).toBe(link);
      expect(warnings).toBe("1");
    },
  );

  describe.skipIf(process.platform === "win32")("with a new version on trial after Cortex's update", () => {
    /** An install with an old and a new release, whose `node` is a script. */
    function install(node: string, options?: Parameters<typeof launcherScript>[0]) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), `${BRAND.id}-trial-`)));
      dirs.push(root);
      for (const [release, script] of [
        ["old", 'echo "old $3"'],
        ["new", node],
      ] as const) {
        mkdirSync(join(root, "releases", release, "bin"), { recursive: true });
        mkdirSync(join(root, "releases", release, "lib"));
        writeFileSync(join(root, "releases", release, "bin", LAUNCHER_NAME), launcherScript(options), { mode: 0o755 });
        writeFileSync(join(root, "releases", release, "lib", "node"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      }
      symlinkSync(join("releases", "new"), join(root, "current"));
      mkdirSync(join(root, "update"));
      const trial = join(root, TRIAL_FILE);
      writeFileSync(trial, "old\nnew\n");
      const start = (arg = "--service") =>
        spawnSync(join(root, "current", "bin", LAUNCHER_NAME), [arg], {
          encoding: "utf8",
          env: { PATH: process.env.PATH },
        });
      return { trial, start, starts: () => readFileSync(trial, "utf8").split("\n").slice(2, -1) };
    }

    it("runs the old one at the fourth start that decided nothing", () => {
      const { start, starts } = install("exit 1");
      for (let i = 1; i <= TRIAL_STARTS; i++) {
        expect(start().status).toBe(1);
        expect(starts()).toEqual(Array<string>(i).fill(TRIAL_START));
      }
      expect(start()).toMatchObject({ status: 0, stdout: "old --service\n" });
      expect(starts()).toHaveLength(TRIAL_STARTS);
    });

    it("counts only the service's starts, and only of the release on trial", () => {
      const { trial, start, starts } = install("echo new");
      expect(start("--version").stdout).toBe("new\n");
      expect(starts()).toEqual([]);
      writeFileSync(trial, `old\nother\n${`${TRIAL_START}\n`.repeat(9)}`);
      expect(start().stdout).toBe("new\n");
      expect(starts()).toHaveLength(9);
      rmSync(trial);
      expect(start().stdout).toBe("new\n");
    });

    it("starts the new one all the same when the old one is gone", () => {
      const { trial, start } = install("echo new");
      writeFileSync(trial, `gone\nnew\n${`${TRIAL_START}\n`.repeat(9)}`);
      expect(start().stdout).toBe("new\n");
    });

    it("ends one that hangs, and leaves one that has made it alone", () => {
      const often = { everySeconds: 0.1, looks: 3 };
      expect(install("exec sleep 30", often).start().signal).toBe("SIGKILL");
      const made = install('rm "$(dirname "$0")/../../../update/trial"; sleep 1; echo made it', often);
      expect(made.start().stdout).toBe("made it\n");
    });
  });

  it("starts Node from this repo as the release does", () => {
    for (const path of ["../package.json", "../../cortex/package.json"]) {
      const { scripts } = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as {
        scripts: { start: string };
      };
      expect(scripts.start).toContain(`node ${SERVER_NODE_FLAGS.join(" ")} dist/`);
    }
  });
});
