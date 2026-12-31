import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loginShellQuote } from "../../integrations/remoteTerminal.ts";
import { machineCheckScript, parseMachineCheck } from "./checkScript.ts";

const posix = process.platform !== "win32";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Where this computer has the shell, null when it hasn't: Homebrew's folder isn't on the PATH the script is given. */
const pathOf = (shell: string): string | null => {
  try {
    return execFileSync("sh", ["-c", `command -v ${shell}`], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

describe("reading what the check script printed", () => {
  it("takes each finding, and knows a script that ran to its end", () => {
    const found = parseMachineCheck(
      [
        "tmux=no",
        "cli.claude-code=yes",
        "cli.codex=no",
        "folder=no",
        "open",
        "os.id=arch",
        "os.name=Arch Linux",
        "pm=pacman",
        "checked",
      ].join("\n"),
    );
    expect(found).toEqual({
      checked: true,
      tmux: false,
      folder: false,
      clis: { "claude-code": true, codex: false },
      open: true,
      os: { id: "arch", name: "Arch Linux", packageManager: "pacman" },
    });
  });

  it("reads apt-get as apt, and a cut-short script as not checked", () => {
    expect(parseMachineCheck("pm=apt-get\nos.id=ubuntu\n").os).toEqual({
      id: "ubuntu",
      name: null,
      packageManager: "apt",
    });
    expect(parseMachineCheck("tmux=yes\n")).toMatchObject({ checked: false, tmux: true, os: null });
    expect(parseMachineCheck("pm=yum\nchecked").os).toBeNull();
  });

  it("has no double quote, which cmd.exe on a Windows board can't carry", () => {
    expect(machineCheckScript({ clis: [{ id: "codex", exe: "codex" }], cwd: "/w/app" })).not.toContain('"');
  });
});

describe.runIf(posix)("the check script on a machine", () => {
  /** A home whose ~/.local/bin (on the script's PATH, as an installer puts it there) has tmux and claude, not codex. */
  function home() {
    const dir = mkdtempSync(join(tmpdir(), "check-script-"));
    dirs.push(dir);
    const bin = join(dir, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    for (const tool of ["tmux", "claude"]) writeFileSync(join(bin, tool), "#!/bin/sh\n", { mode: 0o755 });
    return dir;
  }
  const script = machineCheckScript({
    clis: [
      { id: "claude-code", exe: "claude" },
      { id: "codex", exe: "codex-not-installed-here" },
    ],
  });

  // Each login shell ssh may hand the command to, running `sh -lc` with it as the one argument.
  it.each(["sh", "bash", "zsh", "fish"].filter((shell) => pathOf(shell) !== null))(
    "reads the same through %s",
    (shell) => {
      const dir = home();
      const out = execFileSync(pathOf(shell)!, ["-c", `sh -lc ${loginShellQuote(script)}`], {
        encoding: "utf8",
        env: { HOME: dir, PATH: "/usr/bin:/bin" },
      });
      expect(parseMachineCheck(out)).toMatchObject({
        checked: true,
        tmux: true,
        clis: { "claude-code": true, codex: false },
      });
    },
  );
});
