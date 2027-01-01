import { describe, expect, it } from "vitest";
import {
  cmdQuote,
  consoleLaunch,
  copyCommand,
  customTerminal,
  psQuote,
  resolveTerminal,
  shQuote,
  wtFocus,
  wtLaunch,
  type TerminalHost,
  type WtProfile,
} from "./terminal.ts";

const ID = "b76a4a91-3196-48df-a421-9a32d5ac9978";
const RESUME = ["claude", "--resume", ID];
const COPILOT = ["copilot", `--resume=${ID}`];

describe("quoting", () => {
  it.each([
    ["/home/me/repo", "/home/me/repo"],
    ["C:\\Code\\repo", "'C:\\Code\\repo'"],
    ["/home/me/my repo", "'/home/me/my repo'"],
    ["it's", "'it'\\''s'"],
    ["$(rm -rf ~)", "'$(rm -rf ~)'"],
    ["a;b", "'a;b'"],
    ["", "''"],
  ])("sh %j → %s", (value, expected) => expect(shQuote(value)).toBe(expected));

  it.each([
    ["C:\\Code\\repo", "C:\\Code\\repo"],
    ["C:\\My Code", "'C:\\My Code'"],
    ["O'Brien", "'O''Brien'"],
    ["$env:USERPROFILE", "'$env:USERPROFILE'"],
    ["@splat", "'@splat'"],
    ["a,b", "'a,b'"],
    [`--resume=${ID}`, `--resume=${ID}`],
    // PowerShell ends a single-quoted string at a typographic quote too.
    ["it’s ‘done’", "'it’’s ‘‘done’’'"],
  ])("PowerShell %j → %s", (value, expected) => expect(psQuote(value)).toBe(expected));

  it("cmd quotes paths with spaces and refuses a double quote", () => {
    expect(cmdQuote("C:\\Code")).toBe("C:\\Code");
    expect(cmdQuote("C:\\My Code & co")).toBe('"C:\\My Code & co"');
    expect(() => cmdQuote('C:\\a"b')).toThrow(/Can't quote/);
  });
});

describe("copyCommand", () => {
  it("changes to the folder first, quoted for each shell", () => {
    expect(copyCommand("bash", RESUME, "C:\\My Code")).toBe(`cd 'C:\\My Code' && claude --resume ${ID}`);
    expect(copyCommand("cmd", RESUME, "C:\\My Code")).toBe(`cd /d "C:\\My Code" && claude --resume ${ID}`);
    expect(copyCommand("powershell", COPILOT, "C:\\Bob's")).toBe(
      `Set-Location -LiteralPath 'C:\\Bob''s'; copilot --resume=${ID}`,
    );
    expect(copyCommand("sh", RESUME, "/srv/x")).toBe(`cd /srv/x && claude --resume ${ID}`);
  });
});

describe("launching", () => {
  const bash: WtProfile = { guid: "{git}", name: "Git Bash", shell: "bash", exe: "C:\\Git\\bin\\bash.exe" };

  it("opens a Windows Terminal tab in the last window, escaping ; so it reaches the shell", () => {
    expect(wtLaunch("wt.exe", bash, RESUME, "C:\\a;b")).toEqual({
      file: "wt.exe",
      args: [
        "-w",
        "0",
        "new-tab",
        "-p",
        "{git}",
        "-d",
        "C:\\a\\;b",
        "C:\\Git\\bin\\bash.exe",
        "-l",
        "-i",
        "-c",
        `claude --resume ${ID}\\; exec bash`,
      ],
      cwd: "C:\\a;b",
    });
  });

  it("opens a console window with start, leaving the folder off the command line", () => {
    const spec = consoleLaunch("powershell", COPILOT, "C:\\My & Code");
    expect(spec).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", `"start "" powershell.exe -NoExit -Command "copilot --resume=${ID}""`],
      cwd: "C:\\My & Code",
      verbatim: true,
    });
    expect(consoleLaunch("cmd", RESUME, "C:\\x").args[3]).toBe(`"start "" cmd.exe /k claude --resume ${ID}"`);
  });

  it("fills in a custom template for the platform shell", () => {
    const win = customTerminal("wezterm start --cwd {cwd} -- cmd /k {command}", { platform: "win32" });
    expect(win.launch(RESUME, "C:\\My Code")).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", `"wezterm start --cwd "C:\\My Code" -- cmd /k claude --resume ${ID}"`],
      cwd: "C:\\My Code",
      verbatim: true,
    });
    const posix = customTerminal("alacritty --working-directory {cwd} -e {command}", { platform: "linux" });
    expect(posix.launch(RESUME, "/home/me/it's")).toEqual({
      file: "/bin/sh",
      args: ["-c", `alacritty --working-directory '/home/me/it'\\''s' -e claude --resume ${ID}`],
      cwd: "/home/me/it's",
    });
  });
});

describe("resolveTerminal", () => {
  const host = (over: Partial<TerminalHost>): TerminalHost => ({
    platform: "win32",
    env: {},
    readFile: () => null,
    which: () => null,
    ...over,
  });

  it("uses Terminal on macOS through AppleScript, escaping the script", () => {
    const t = resolveTerminal({ kind: "auto" }, host({ platform: "darwin" }));
    const spec = t.launch(RESUME, '/Users/me/a "quoted" \\ dir');
    expect(spec.file).toBe("osascript");
    expect(spec.args[1]).toBe(
      `tell application "Terminal" to do script "cd '/Users/me/a \\"quoted\\" \\\\ dir' && claude --resume ${ID}"`,
    );
  });

  it("won't hand cmd a folder containing %, which it would expand", () => {
    const t = customTerminal("wezterm start --cwd {cwd} -- {command}", { platform: "win32" });
    expect(() => t.launch(RESUME, "C:\\100%PATH%x")).toThrow(/containing %/);
  });
});

describe("a task's named window", () => {
  const cmd: WtProfile = { guid: "{c}", name: "cmd", shell: "cmd", exe: "cmd.exe" };

  it("refuses a window name the board didn't make", () => {
    expect(() => wtFocus("wt.exe", "x new-tab calc", "C:\\x")).toThrow(/Not a window name/);
    expect(() => wtLaunch("wt.exe", cmd, RESUME, "C:\\x", { name: "-w;0" })).toThrow(/Not a window name/);
  });
});
