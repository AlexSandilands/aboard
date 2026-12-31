import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, CLI_INSTALL_DIR, CLI_LAUNCHER_NAME, SERVER_LAUNCHER_NAME } from "@repo/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { linkCommandLine } from "./commandLine.ts";

let home: string;
beforeEach(() => void (home = mkdtempSync(join(tmpdir(), `${BRAND.id}-command-`))));
afterEach(() => rmSync(home, { recursive: true, force: true }));

const root = () => join(home, ".local", "share", SERVER_LAUNCHER_NAME);
const target = () => join(root(), "current", "bin", CLI_LAUNCHER_NAME);
const command = () => join(home, ".local", "bin", CLI_LAUNCHER_NAME);
const release = () => {
  mkdirSync(join(root(), "current", "bin"), { recursive: true });
  writeFileSync(target(), "");
};

it.skipIf(process.platform === "win32")("puts the release's command line on the PATH, over one installed alone", () => {
  // A release from before the command line has none.
  linkCommandLine(root(), home);
  expect(existsSync(command())).toBe(false);
  release();
  linkCommandLine(root(), home);
  expect(readlinkSync(command())).toBe(target());
  unlinkSync(command());
  symlinkSync(join(home, ".local", "share", CLI_INSTALL_DIR, "current", "bin", CLI_LAUNCHER_NAME), command());
  linkCommandLine(root(), home);
  expect(readlinkSync(command())).toBe(target());
});

it.skipIf(process.platform === "win32")("leaves a program of the user's own alone", () => {
  release();
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  symlinkSync("/opt/other/program", command());
  linkCommandLine(root(), home);
  expect(readlinkSync(command())).toBe("/opt/other/program");
});
