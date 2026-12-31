import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionStatusReader, systemProcessProbe, type LockFile } from "./agentSessions.ts";
import { createLockReads } from "./lockReads.ts";
import { createMacProbe, createToolRunner, parseLsof, parsePs, type RunTool, type ToolResult } from "./macProcesses.ts";

const A = "01a2cdc0-e29c-7eb3-9b7a-da841ab838ce";
const B = "281c94df-4d58-4101-a011-dc1e0bc09dd6";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempFolder(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mac processes-")));
  roots.push(root);
  return root;
}

const lockFile = (path: string): LockFile => ({ path, command: "codex" });
const said = (stdout: string, code = 0, stderr = ""): ToolResult => ({
  code,
  stdout,
  stderr,
});

// As macOS 27.3 printed them.
const PS = `    1     0 Thu Dec 31 18:24:01 2026     /sbin/launchd
  699     1 Thu Dec 31 18:24:12 2026     /Users/me/.t3/runtime/launcher/t3
  730   699 Thu Dec 31 18:24:12 2026     /Users/me/.t3/runtime/versions/0.1.19-nightly.20261231.7058/t3
19866   730 Fri Jan  1 09:18:19 2027     codex
19970 19866 Fri Jan  1 09:18:25 2027     /opt/homebrew/Caskroom/codex/0.180.0/bin/codex-code-mode-host
 6857     1 Thu Dec 31 19:10:56 2026     /Users/me/.codex/packages/app-server-daemon/releases/0.180.0-aarch64-apple-darwin/bin/codex
  800     1 Thu Dec 31 18:30:00 2026     /Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)
  801   800 Thu Dec 31 18:30:01 2026     codex
`;

describe("what lsof and ps print on macOS", () => {
  it("reads who has each file open, a path with a space and several holders included", () => {
    const stdout = [
      "p19866",
      "f41",
      `n/Users/me/.codex/thread-writer-locks/${A}.lock`,
      "f42",
      `n/Users/me/.codex/thread-writer-locks/${A}.lock`,
      "f43",
      "n/Users/me/a b/two.lock",
      "p20001",
      "f7",
      "n/Users/me/a b/two.lock",
      "",
    ].join("\n");
    expect(parseLsof(stdout)).toEqual(
      new Map([
        [`/Users/me/.codex/thread-writer-locks/${A}.lock`, [19866]],
        ["/Users/me/a b/two.lock", [19866, 20001]],
      ]),
    );
    expect(parseLsof("")).toEqual(new Map());
  });

  it("reads each process's parent, start and name, without the folder of its program", () => {
    const rows = parsePs(PS);
    expect(rows.size).toBe(8);
    expect(rows.get(19866)).toEqual({
      ppid: 730,
      startedAt: Date.parse("2027-01-01T09:18:19Z"),
      name: "codex",
    });
    expect(rows.get(730)?.name).toBe("t3");
    expect(rows.get(800)?.name).toBe("T3 Code (Nightly)");
  });
});

describe("the macOS probe", () => {
  it("asks lsof once for all the files that exist, and answers by the path it was asked for", async () => {
    const root = tempFolder();
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    for (const name of ["one.lock", "two.lock"]) writeFileSync(join(root, "real", name), "");
    const run = vi.fn<RunTool>(async () => said(`p7\nf3\nn${join(root, "real", "one.lock")}\n`, 1));
    const files = ["one.lock", "two.lock", "gone.lock"].map((name) => lockFile(join(root, "link", name)));
    // It exits with 1 here, as one of the files isn't open.
    expect(await createMacProbe(run).lockHolders(files)).toEqual(new Map([[join(root, "link", "one.lock"), [7]]]));
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![1].slice(-3)).toEqual([
      "--",
      join(root, "real", "one.lock"),
      join(root, "real", "two.lock"),
    ]);
  });

  it("doesn't start lsof when none of the files exist, nor their folder", async () => {
    const run = vi.fn<RunTool>();
    const root = tempFolder();
    const files = [join(root, "a.lock"), join(root, "gone", "a.lock")].map(lockFile);
    expect(await createMacProbe(run).lockHolders(files)).toEqual(new Map());
    expect(run).not.toHaveBeenCalled();
  });

  it("says nothing of the files when their folder can't be resolved, or doesn't answer in time", async () => {
    const run = vi.fn<RunTool>(async () => said("", 1));
    const files = [lockFile(join(tempFolder(), "a.lock"))];
    writeFileSync(files[0]!.path, "");
    const denied = () => Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    await expect(createMacProbe(run, denied).lockHolders(files)).rejects.toThrow("EACCES");
    const reads = createLockReads(50);
    let answer!: () => void;
    const hung = createMacProbe(run, (read) => reads(() => new Promise<void>((done) => (answer = done)).then(read)));
    await expect(hung.lockHolders(files)).rejects.toThrow("doesn't answer");
    await expect(createMacProbe(run, reads).lockHolders(files)).rejects.toThrow("doesn't answer");
    expect(run).not.toHaveBeenCalled();
    answer();
    await vi.waitFor(async () => expect(await createMacProbe(run, reads).lockHolders(files)).toEqual(new Map()));
  });

  it("takes exit 1 for an answer, and any other trouble for none", async () => {
    const path = join(tempFolder(), "one.lock");
    writeFileSync(path, "");
    const holders = (result: ToolResult) => createMacProbe(async () => result).lockHolders([lockFile(path)]);
    expect(await holders(said("", 1))).toEqual(new Map());
    // Codex deleted the file between the look and the call.
    expect(await holders(said("", 1, `lsof: status error on ${path}: No such file or directory\n`))).toEqual(new Map());
    await expect(holders(said("", 1, "lsof: can't get PID byte count: Operation not permitted\n"))).rejects.toThrow(
      "Operation not permitted",
    );
    await expect(holders(said("", 2))).rejects.toThrow("exited with 2");
    await expect(holders(said("p7\nf3\nn/somewhere/else.lock\n"))).rejects.toThrow("wasn't asked for");
  });

  it("tells a process under T3 Code's server or desktop app from one that isn't", async () => {
    const run = vi.fn<RunTool>(async () => said(PS));
    const about = await createMacProbe(run).about([19866, 801, 6857, 4]);
    expect(run).toHaveBeenCalledTimes(1);
    expect([...about].map(([pid, { underT3 }]) => [pid, underT3])).toEqual([
      [19866, true],
      [801, true],
      [6857, false],
      [4, false],
    ]);
    expect(about.get(6857)?.startedAt).toBe(Date.parse("2026-12-31T19:10:56Z"));
    expect(about.get(4)).toMatchObject({ startedAt: null, cli: null });
    await expect(createMacProbe(async () => said("", 1)).about([1])).rejects.toThrow("ps exited with 1");
  });

  it("tells each CLI's process by its whole name", async () => {
    const names = ["/x/codex", "antigravity", "/x/agy", "/x/codex-monitor", "agy-inspect", "antigravity-helper", "cat"];
    const table = names.map((name, i) => `${i + 10} 1 Thu Dec 31 18:24:12 2026     ${name}\n`).join("");
    const about = await createMacProbe(async () => said(table)).about(names.map((_, i) => i + 10));
    expect([...about.values()].map(({ cli }) => cli)).toEqual([
      "codex",
      "antigravity",
      "antigravity",
      null,
      null,
      null,
      null,
    ]);
  });

  it("reads the folder a process runs in, or says it is gone", async () => {
    const cwd = (run: RunTool) => createMacProbe(run).cwd(19866);
    expect(await cwd(async () => said("p19866\nfcwd\nn/Users/me/my code\n"))).toBe("/Users/me/my code");
    expect(await cwd(async () => said("", 1))).toBeNull();
    await expect(cwd(async () => said("", 1, "lsof: something new\n"))).rejects.toThrow("something new");
    await expect(cwd(() => Promise.reject(new Error("lsof took longer than 5s")))).rejects.toThrow("took longer");
  });

  it("reads a process's arguments, or says it is gone", async () => {
    const args = (run: RunTool) => createMacProbe(run).args(6857);
    expect(await args(async () => said("/Users/me/bin/codex app-server --listen unix://\n"))).toEqual([
      "/Users/me/bin/codex",
      "app-server",
      "--listen",
      "unix://",
    ]);
    expect(await args(async () => said("", 1))).toBeNull();
    await expect(args(async () => said("", 1, "ps: something new\n"))).rejects.toThrow("something new");
  });

  it("gives sessions their status: open, working, idle, not running, and unknown when lsof fails", async () => {
    const root = tempFolder();
    const dirs = {
      claudeDir: join(root, ".claude"),
      copilotDir: join(root, ".copilot"),
      antigravityDir: join(root, "agy"),
      antigravityAppDir: join(root, "agy-app"),
      codexHome: join(root, ".codex"),
    };
    const codexLock = join(dirs.codexHome, "thread-writer-locks", `${A}.lock`);
    const agyLock = join(dirs.antigravityDir, "presence", `${B}.lock`);
    const logs = join(dirs.codexHome, "sessions", "2027", "01", "01");
    for (const dir of [join(codexLock, ".."), join(agyLock, ".."), logs]) mkdirSync(dir, { recursive: true });
    for (const path of [codexLock, agyLock]) writeFileSync(path, "");
    const turn = (...types: string[]) =>
      writeFileSync(
        join(logs, `rollout-2027-01-01T10-00-00-${A}.jsonl`),
        types
          .map((type) => ({
            timestamp: "2027-01-01T10:00:00.000Z",
            type: "event_msg",
            payload: { type, turn_id: "1" },
          }))
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(""),
      );
    let lsof = said(`p6857\nf4\nn${codexLock}\np9\nf5\nn${agyLock}\n`);
    let agy: "busy" | "idle" | null = null;
    const statuses = async () => {
      const reader = createSessionStatusReader({
        dirs,
        probe: {
          isAlive: () => true,
          startTimes: async () => null,
          end: () => {},
          ...createMacProbe(async (exe) => (exe.endsWith("ps") ? said(PS) : lsof)),
        },
        readAntigravity: () => (agy ? { status: agy } : null),
      });
      const out = await reader.read([
        { harness: "codex", sessionId: A, cwd: root },
        { harness: "antigravity", sessionId: B, cwd: root },
      ]);
      return [...out.values()].map(({ status }) => status);
    };
    expect(await statuses()).toEqual(["running", "running"]);
    turn("task_started");
    agy = "busy";
    expect(await statuses()).toEqual(["busy", "busy"]);
    turn("task_started", "task_complete");
    agy = "idle";
    expect(await statuses()).toEqual(["idle", "idle"]);
    lsof = said("", 1);
    expect(await statuses()).toEqual(["not_running", "not_running"]);
    lsof = said("", 1, "lsof: something new\n");
    expect(await statuses()).toEqual(["unknown", "unknown"]);
  });
});

describe.skipIf(process.platform === "win32")("running a tool", () => {
  it("gives its exit code and output, and rejects when it can't start", async () => {
    const run = createToolRunner();
    expect(await run("/bin/sh", ["-c", "echo out; echo err >&2; exit 1"], {})).toEqual(said("out\n", 1, "err\n"));
    await expect(run("/nowhere/tool", [], {})).rejects.toThrow("ENOENT");
  });

  it("gives up on one that takes too long, and works again once that one is gone", async () => {
    const run = createToolRunner(200);
    const slow = run("/bin/sh", ["-c", "exec sleep 30"], {});
    await expect(slow).rejects.toThrow("sh took longer than 0.2s");
    await vi.waitFor(async () => expect((await run("/bin/sh", ["-c", "exit 0"], {})).code).toBe(0));
  });
});

describe.runIf(process.platform === "darwin")("the real tools", () => {
  it("says a session whose lock file is gone isn't running, when it is ended", async () => {
    const root = tempFolder();
    const codexHome = join(root, ".codex");
    mkdirSync(join(codexHome, "thread-writer-locks"), { recursive: true });
    const reader = createSessionStatusReader({
      dirs: { claudeDir: root, copilotDir: root, antigravityDir: root, antigravityAppDir: root, codexHome },
      probe: systemProcessProbe,
    });
    expect(await reader.processes({ harness: "codex", sessionId: A, cwd: root })).toEqual({ pids: [], inApp: false });
  });

  it("find this process by a file it has open, its folder and its start", async () => {
    const probe = createMacProbe(createToolRunner());
    const root = tempFolder();
    const [open, free] = ["é open.lock", "free.lock"].map((name) => join(root, name)) as [string, string];
    writeFileSync(free, "");
    const fd = openSync(open, "w");
    try {
      expect(await probe.lockHolders([open, free].map(lockFile))).toEqual(new Map([[open, [process.pid]]]));
    } finally {
      closeSync(fd);
    }
    // One that isn't there at all is nobody's either.
    expect(await probe.lockHolders([open, free, join(root, "gone.lock")].map(lockFile))).toEqual(new Map());
    expect(await probe.cwd(process.pid)).toBe(realpathSync.native(process.cwd()));
    expect((await probe.args(process.pid))?.length).toBeGreaterThan(0);
    const startedAt = (await probe.about([process.pid])).get(process.pid)?.startedAt;
    expect(Math.abs(startedAt! - (Date.now() - process.uptime() * 1000))).toBeLessThan(3_000);
  });
});
