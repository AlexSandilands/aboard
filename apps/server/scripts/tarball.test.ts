import { spawn, spawnSync } from "node:child_process";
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
import { RESTART_EXIT_CODE, TRIAL_FILE, TRIAL_START, TRIAL_STARTS } from "../src/updates/trial.ts";
import { cliLauncherScript, launcherScript } from "./tarball.ts";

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

  it.skipIf(process.platform === "win32")("runs the command line on the Node beside it, through a symlink", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `${BRAND.id}-launcher-`)));
    dirs.push(dir);
    mkdirSync(join(dir, "release", "bin"), { recursive: true });
    mkdirSync(join(dir, "release", "lib"));
    writeFileSync(join(dir, "release", "bin", "cli"), cliLauncherScript(), { mode: 0o755 });
    writeFileSync(join(dir, "release", "lib", "node"), '#!/bin/sh\nprintf "%s|" "$@"\nexit 3\n', { mode: 0o755 });
    symlinkSync("release/bin/cli", join(dir, "link"));
    const out = spawnSync(join(dir, "link"), ["boards", "create", "Old work"], { encoding: "utf8" });
    expect([out.stdout, out.status]).toEqual([`${dir}/release/lib/cli.mjs|boards|create|Old work|`, 3]);
  });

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
      const start = (arg = "--service", env: Record<string, string> = {}) =>
        spawnSync(join(root, "current", "bin", LAUNCHER_NAME), [arg], {
          encoding: "utf8",
          env: { PATH: process.env.PATH, ...env },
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

    /** The new release with the real Node, on a server that is `script`. */
    function onNode(script: string) {
      const s = install(`exec "${process.execPath}" "$@"`);
      writeFileSync(join(s.trial, "../../releases/new/lib/server.mjs"), script);
      return s;
    }

    it("starts again after an exit that says all is well, which nobody asked for, and then runs the old one", () => {
      for (const script of ["", "process.exit(0);"]) {
        const { start } = onNode(script);
        for (let i = 1; i <= TRIAL_STARTS; i++) expect(start().status).toBe(RESTART_EXIT_CODE);
        expect(start()).toMatchObject({ status: 0, stdout: "old --service\n" });
      }
    });

    it("leaves any other end as it is, and one after the trial", () => {
      expect(onNode("process.exit(3);").start().status).toBe(3);
      const { trial, start } = onNode(`import { rmSync } from "node:fs"; rmSync(process.env.TRIAL_PATH);`);
      expect(start("--service", { TRIAL_PATH: trial }).status).toBe(0);
      // And gives what it starts nothing to go by.
      const env = onNode(`console.log(Object.keys(process.env).filter((key) => key.endsWith("_TRIAL")).length);`);
      expect(env.start().stdout).toBe("0\n");
    });

    it.each([
      ["before it listens for it", ""],
      ["once it does", `process.on("SIGTERM", () => setTimeout(() => process.exit(0), 50));`],
    ])("stays stopped when it is told to stop, %s", async (_when, handler) => {
      const { trial } = onNode(`${handler} setInterval(() => {}, 1000); console.log("up");`);
      const child = spawn(join(trial, "../../current/bin", LAUNCHER_NAME), ["--service"], {
        env: { PATH: process.env.PATH },
        stdio: ["ignore", "pipe", "inherit"],
      });
      const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
      await new Promise((resolve) => child.stdout.once("data", resolve));
      child.kill("SIGTERM");
      expect(await ended).toEqual([0, null]);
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
