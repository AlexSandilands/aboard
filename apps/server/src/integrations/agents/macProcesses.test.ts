import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionStatusReader, systemProcessProbe, type LockFile } from "./agentSessions.ts";
import { createMacProbe, createToolRunner } from "./macProcesses.ts";

const A = "01a2cdc0-e29c-7eb3-9b7a-da841ab838ce";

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

describe.skipIf(process.platform === "win32")("running a tool", () => {
  it("gives its exit code and output, and rejects when it can't start", async () => {
    const run = createToolRunner();
    expect(await run("/bin/sh", ["-c", "echo out; echo err >&2; exit 1"], {})).toEqual({
      code: 1,
      stdout: "out\n",
      stderr: "err\n",
    });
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
