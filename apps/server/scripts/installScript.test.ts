import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BRAND,
  CLI_INSTALL_DIR,
  CLI_LAUNCHER_NAME,
  JOIN_HERE_COMMAND,
  JOIN_ONLY_EXIT_CODE,
  JOIN_ONLY_FLAG,
  JOIN_PORT_FLAG,
  SERVER_CHECKSUMS,
  SERVER_LAUNCHER_NAME,
  brandEnv,
  cliInstallScript,
  cliReleaseName,
  runnerInstallScript,
  serverPlatformOf,
  serverReleaseName,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { systemdUnit } from "../src/osService/definitions.ts";

// The install script run for real, against a folder standing in for the release. The "runner" in the tarball is a
// stub that records how it was called, so nothing is installed on the machine running the tests.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VERSION = "9.9.9";
const platform = serverPlatformOf(process.platform, process.arch);

interface Release {
  tamper?: boolean;
  version?: string;
  /** What the stand-in's `join-here --check` and its joining exit with (osService/joinHere.ts has the real answers). */
  check?: number;
  joins?: number;
  /** A release from before the command line. */
  withoutCli?: boolean;
}

function published(options: Release = {}) {
  const version = options.version ?? VERSION;
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-install-`));
  dirs.push(dir);
  const name = serverReleaseName(version, platform!);
  const release = join(dir, "release");
  mkdirSync(join(release, name, "bin"), { recursive: true });
  const bind = brandEnv("BIND");
  writeFileSync(
    join(release, name, "bin", SERVER_LAUNCHER_NAME),
    // It says which version it is, as the real launcher does, without counting that as a call.
    `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "$* bind=\${${bind}:-} path=$PATH self=$0" >> "$HOME/calls"\n` +
      // Joining is told apart from the service's install by the command, and checking from joining by its flag.
      `[ "$1" = ${JOIN_HERE_COMMAND} ] || exit 0\n[ "$2" = --check ] && exit ${options.check ?? 0}\nexit ${options.joins ?? 0}\n`,
    { mode: 0o755 },
  );
  if (!options.withoutCli) {
    writeFileSync(join(release, name, "bin", CLI_LAUNCHER_NAME), "#!/bin/sh\necho runner cli\n", { mode: 0o755 });
  }
  spawnSync("tar", ["-czf", join(release, `${name}.tar.gz`), "-C", release, name]);
  rmSync(join(release, name), { recursive: true });
  const sum = createHash("sha256")
    .update(options.tamper ? "other" : readFileSync(join(release, `${name}.tar.gz`)))
    .digest("hex");
  writeFileSync(join(release, SERVER_CHECKSUMS), `${sum}  ${name}.tar.gz\n`);
  const home = join(dir, "home");
  mkdirSync(home);
  const dataHome = { is: "" };
  const run = (...args: string[]) =>
    spawnSync("sh", ["-s", "--", "--version", version, "--base-url", pathToFileURL(release).href, ...args], {
      input: runnerInstallScript("1.0.0"),
      encoding: "utf8",
      // A login shell that adds to PATH, as the user's own would.
      env: { HOME: home, PATH: process.env.PATH, SHELL: "/bin/sh", ENV: "", XDG_DATA_HOME: dataHome.is },
    });
  const root = join(home, ".local", "share", SERVER_LAUNCHER_NAME);
  const calls = () => (existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8") : "");
  /** The arguments of each call, one a line. */
  const asked = () => [...calls().matchAll(/^(.*) bind=/gm)].map(([, args]) => args);
  return { run, root, home, name, calls, asked, dataHome };
}

const BOARD = "https://board.example.com/b/k3f9x2ab";
const CODE = "K7P4-9QXM";
const CHECK = `${JOIN_HERE_COMMAND} --check ${BOARD}`;
const JOIN = `${JOIN_HERE_COMMAND} ${BOARD} ${CODE}`;

describe.skipIf(platform === null)("install-runner.sh", () => {
  it("downloads, checks and unpacks the release, links it, installs the service and says how to join a board", () => {
    const { run, root, home, name, calls } = published();
    const out = run("--port", "4400");
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("choose Add machine there and paste the line it");
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${name}`);
    expect(readlinkSync(join(home, ".local", "bin", SERVER_LAUNCHER_NAME))).toBe(
      join(root, "current", "bin", SERVER_LAUNCHER_NAME),
    );
    // Listening on this machine only: the machine connects out to its board.
    expect(calls().trim().split("\n")).toEqual([expect.stringMatching(/^service install bind= path=/)]);
  });

  it("puts the command line beside it, and leaves another program by that name alone", () => {
    const { run, root, home } = published();
    expect(run().status).toBe(0);
    const command = join(home, ".local", "bin", CLI_LAUNCHER_NAME);
    expect(readlinkSync(command)).toBe(join(root, "current", "bin", CLI_LAUNCHER_NAME));

    for (const mine of [() => writeFileSync(command, "mine"), () => symlinkSync(join(home, "my-program"), command)]) {
      unlinkSync(command);
      mine();
      const again = run();
      expect([again.status, again.stderr]).toEqual([0, ""]);
      expect(again.stdout).toContain("is something else");
    }
    expect(readlinkSync(command)).toBe(join(home, "my-program"));
  });

  it("installs a release from before the command line", () => {
    const { run, home } = published({ withoutCli: true });
    expect(run().status).toBe(0);
    expect(existsSync(join(home, ".local", "bin", CLI_LAUNCHER_NAME))).toBe(false);
  });

  // docs/features/backup.md#the-copy-an-update-makes: the way back by hand starts from the service file alone.
  it("can be found again from the service file, wherever the data home is", () => {
    const { run, home, name, calls, dataHome } = published();
    dataHome.is = join(home, "my data");
    expect(run().status).toBe(0);
    // The service runs the path its launcher was started by.
    const command = /self=(.*)$/m.exec(calls())![1]!;
    const unit = systemdUnit({ command: [command, "--service"], environment: {}, logFile: "" }, home).contents;
    const link = /^ExecStart="([^"]+)"/m.exec(unit)![1]!;
    expect(link).not.toContain("/current/bin/");
    const target = spawnSync("readlink", [link], { encoding: "utf8" }).stdout.trim();
    const [folder, rest] = target.split("/current/bin/");
    expect([folder, rest]).toEqual([join(dataHome.is, SERVER_LAUNCHER_NAME), SERVER_LAUNCHER_NAME]);
    const old = join(folder!, "releases", name, "bin", SERVER_LAUNCHER_NAME);
    expect(spawnSync(old, ["--version"], { encoding: "utf8" }).stdout.trim()).toBe(VERSION);
  });

  it("installs over what is there without downloading again", () => {
    const { run, calls } = published();
    expect(run().status).toBe(0);
    const again = run();
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already downloaded");
    expect(calls().trim().split("\n")).toHaveLength(2);
  });

  it("never moves a runner that is already there back a version", () => {
    const { run, root, name, calls } = published();
    expect(run().status).toBe(0);
    const before = calls();
    for (const older of ["9.9.8", "1.20.0", `${VERSION}-rc.1`]) {
      const out = run("--version", older);
      expect([older, out.status]).toEqual([older, 1]);
      expect(out.stderr).toContain(`is on ${VERSION}, newer than ${older}`);
      // Refused before anything is downloaded or touched.
      expect(out.stdout).not.toContain("Downloading");
    }
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${name}`);
    expect(calls()).toBe(before);
  });

  it("orders pre-releases by their number, never moving an rc back to an older one", () => {
    const rc = `${VERSION}-rc.10`;
    const { run } = published({ version: rc });
    expect(run().status).toBe(0);
    const older = run("--version", `${VERSION}-rc.2`);
    expect(older.status).toBe(1);
    expect(older.stderr).toContain(`is on ${rc}, newer than ${VERSION}-rc.2`);
    // A later rc and the release are newer: refused only because this stand-in release doesn't have them.
    for (const newer of [`${VERSION}-rc.11`, VERSION]) {
      const out = run("--version", newer);
      expect(out.stderr).not.toContain("newer than");
      expect(out.stderr).toContain("Couldn't download");
    }
  });

  it("installs nothing when the download doesn't match its checksum", () => {
    const { run, root, calls } = published({ tamper: true });
    const out = run();
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("doesn't match its checksum");
    expect(existsSync(join(root, "current"))).toBe(false);
    expect(calls()).toBe("");
  });

  it("says so when the release has no tarball for the version", () => {
    const { run } = published();
    const out = run("--version", "1.2.3");
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("Is there a release 1.2.3");
  });
});

describe.skipIf(platform === null)("install-runner.sh --join", () => {
  it("installs a pre-release and joins, with the code used last", () => {
    const { run, root, home, name, asked } = published({ version: `${VERSION}-rc.2` });
    const out = run("--join", BOARD, CODE);
    expect([out.status, out.stderr]).toEqual([0, ""]);
    // No `service install` of its own: joining installs what is missing.
    expect(asked()).toEqual([CHECK, JOIN]);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${name}`);
    expect(existsSync(join(home, ".local", "bin", SERVER_LAUNCHER_NAME))).toBe(true);
    // Not told to run a second command.
    expect(out.stdout).not.toContain("Add machine");
  });

  it("says which port was asked for, apart from the shell's variable", () => {
    const { run, asked } = published();
    expect(run("--port", "4400", "--join", BOARD, CODE).status).toBe(0);
    expect(asked()).toEqual([CHECK, `${JOIN_HERE_COMMAND} ${JOIN_PORT_FLAG} 4400 ${BOARD} ${CODE}`]);
  });

  it("checks this computer before it changes anything, and leaves nothing behind when it may not join", () => {
    const { run, home, asked } = published({ check: 1 });
    const out = run("--join", BOARD, CODE);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("Nothing was installed, and the code wasn't used.");
    expect(asked()).toEqual([CHECK]);
    expect(existsSync(join(home, ".local", "bin"))).toBe(false);
    expect(existsSync(join(home, ".local", "share", SERVER_LAUNCHER_NAME))).toBe(false);
  });

  it("joins with a runner that isn't the service's from the download, and keeps none of it", () => {
    const { run, root, home, asked } = published({ check: JOIN_ONLY_EXIT_CODE });
    expect(run("--join", BOARD, CODE).status).toBe(0);
    // Told not to install: the service would run a release that is deleted next.
    expect(asked()).toEqual([CHECK, `${JOIN_HERE_COMMAND} ${JOIN_ONLY_FLAG} ${BOARD} ${CODE}`]);
    expect([existsSync(root), existsSync(join(home, ".local", "bin"))]).toEqual([false, false]);
    const expired = published({ check: JOIN_ONLY_EXIT_CODE, joins: 1 });
    expect(expired.run("--join", BOARD, CODE).status).toBe(1);
  });

  it("downloads nothing for the version that is there, and never touches the install when it may not join", () => {
    const { run, root, name, asked } = published({ check: 1 });
    expect(run().status).toBe(0);
    const out = run("--join", BOARD, CODE);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("already downloaded");
    expect(asked()).toEqual(["service install", CHECK]);
    expect(existsSync(join(root, "releases", name, "bin", SERVER_LAUNCHER_NAME))).toBe(true);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${name}`);
  });

  it("keeps a newer runner and joins with it", () => {
    const { run, root, name, asked } = published();
    expect(run().status).toBe(0);
    const out = run("--version", "9.9.8", "--join", BOARD, CODE);
    expect([out.status, out.stderr]).toEqual([0, ""]);
    expect(out.stdout).toContain(`on ${VERSION}, newer than 9.9.8, so it is kept`);
    expect(out.stdout).not.toContain("Downloading");
    expect(asked()).toEqual(["service install", CHECK, JOIN]);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${name}`);
  });

  it("replaces an older runner once this computer may join", () => {
    const { run, root, name, asked } = published();
    const older = serverReleaseName("9.9.8", platform!);
    const bin = join(root, "releases", older, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, SERVER_LAUNCHER_NAME), "#!/bin/sh\necho 9.9.8\n", { mode: 0o755 });
    symlinkSync(`releases/${older}`, join(root, "current"));
    expect(run("--join", BOARD, CODE).status).toBe(0);
    expect(asked()).toEqual([CHECK, JOIN]);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${name}`);
  });

  it("fails with an expired code, and only joins when it is pasted again", () => {
    const { run, root, name, asked } = published({ joins: 1 });
    expect(run("--join", BOARD, CODE).status).toBe(1);
    expect(readlinkSync(join(root, "current"))).toBe(`releases/${name}`);
    expect(run("--join", BOARD, CODE).stdout).not.toContain("Downloading");
    expect(asked()).toEqual([CHECK, JOIN, CHECK, JOIN]);
  });

  it("passes an odd address on as it is", () => {
    for (const url of ["http://[fd7a:115c:a1e0::1]:4319", "https://a;b'$(id)*.example.com"]) {
      const { run, asked } = published();
      expect(run("--join", url, CODE).status).toBe(0);
      expect(asked()).toEqual([`${JOIN_HERE_COMMAND} --check ${url}`, `${JOIN_HERE_COMMAND} ${url} ${CODE}`]);
    }
  });

  it("needs an address and a code, before it downloads anything", () => {
    const { run, home } = published();
    for (const args of [["--join"], ["--join", BOARD], ["--join", BOARD, ""]]) {
      const out = run(...args);
      expect(out.status).toBe(2);
      expect(out.stderr).toContain("--join needs");
    }
    expect(existsSync(join(home, ".local"))).toBe(false);
  });
});

describe.skipIf(platform === null)("install-cli.sh", () => {
  function cliRelease({ broken = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-install-cli-`));
    dirs.push(dir);
    const release = join(dir, "release");
    const publish = (version: string) => {
      const name = cliReleaseName(version, platform!);
      mkdirSync(join(release, name, "bin"), { recursive: true });
      writeFileSync(
        join(release, name, "bin", CLI_LAUNCHER_NAME),
        broken ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\necho ${version}\n`,
        { mode: 0o755 },
      );
      spawnSync("tar", ["-czf", join(release, `${name}.tar.gz`), "-C", release, name]);
      const sum = createHash("sha256")
        .update(readFileSync(join(release, `${name}.tar.gz`)))
        .digest("hex");
      writeFileSync(join(release, SERVER_CHECKSUMS), `${sum}  ${name}.tar.gz\n`);
    };
    const home = join(dir, "home");
    mkdirSync(home);
    const run = (version: string) =>
      spawnSync("sh", ["-s", "--", "--base-url", pathToFileURL(release).href], {
        input: cliInstallScript(version),
        encoding: "utf8",
        env: { HOME: home, PATH: process.env.PATH },
      });
    const share = join(home, ".local", "share");
    const command = join(home, ".local", "bin", CLI_LAUNCHER_NAME);
    const says = () => spawnSync(command, { encoding: "utf8" }).stdout.trim();
    return { publish, run, home, share, command, says };
  }

  it("installs the command line without a runner or a service, and updates it", () => {
    const { publish, run, share, says } = cliRelease();
    publish("9.9.8");
    const first = run("9.9.8");
    expect([first.status, first.stderr]).toEqual([0, ""]);
    expect(first.stdout).toContain(`${BRAND.id} login`);
    expect(first.stdout).toContain("to your PATH");
    expect(says()).toBe("9.9.8");
    expect(existsSync(join(share, SERVER_LAUNCHER_NAME))).toBe(false);

    publish(VERSION);
    expect(run(VERSION).status).toBe(0);
    expect(says()).toBe(VERSION);
    // The one before isn't kept.
    expect(readdirSync(join(share, CLI_INSTALL_DIR, "releases"))).toEqual([cliReleaseName(VERSION, platform!)]);
    expect(run(VERSION).stdout).toContain("already downloaded");
  });

  it("uses the command line of a runner that is here, and downloads nothing", () => {
    const { run, share, command, says } = cliRelease();
    const bin = join(share, SERVER_LAUNCHER_NAME, "current", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, CLI_LAUNCHER_NAME), "#!/bin/sh\necho from the runner\n", { mode: 0o755 });
    const out = run(VERSION);
    expect([out.status, out.stderr]).toEqual([0, ""]);
    expect(readlinkSync(command)).toBe(join(bin, CLI_LAUNCHER_NAME));
    expect(says()).toBe("from the runner");
    expect(existsSync(join(share, CLI_INSTALL_DIR))).toBe(false);
  });

  it("changes nothing for one that doesn't run here, or where another program has the name", () => {
    const { publish, run, share, command } = cliRelease({ broken: true });
    publish(VERSION);
    expect(run(VERSION).stderr).toContain("doesn't run on this computer");
    expect([existsSync(command), existsSync(join(share, CLI_INSTALL_DIR, "current"))]).toEqual([false, false]);

    const other = cliRelease();
    other.publish(VERSION);
    mkdirSync(join(other.home, ".local", "bin"), { recursive: true });
    writeFileSync(other.command, "mine");
    const out = other.run(VERSION);
    expect([out.status, readFileSync(other.command, "utf8")]).toEqual([1, "mine"]);
    expect(out.stderr).toContain("is another program");
  });
});
