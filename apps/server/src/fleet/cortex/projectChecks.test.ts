import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectCheckFields, SetProjectChecklistInput } from "@repo/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { stackFingerprint } from "../../integrations/git/stackFingerprint.ts";
import { checkEnvironment, checkInvocation, projectChecksOperation, resolveProgram } from "../runner/operations.ts";

// A project's checks on a machine, end to end (docs/features/fleet.md#a-projects-checklist, ADR 0021): the
// board sends the accepted ones as `project.checks`, the runner runs each program it finds on the login PATH with no
// shell, and the board judges what came back.

const posix = process.platform !== "win32";

let home: string;
let bin: string;
beforeAll(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "project-checks-")));
  const app = join(home, "Projects", "app");
  mkdirSync(app, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args],
      {
        cwd: app,
        env: testEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  git("init", "--quiet");
  git("remote", "add", "origin", "git@github.com:acme/app.git");
  writeFileSync(join(app, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "first");
  bin = join(home, "bin");
  mkdirSync(bin);
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool("pnpm", "echo 10.2.0");
  tool("node", "echo v24.1.0");
  tool("slow", "sleep 5");
  tool("java", `echo 'openjdk version "21.0.2" 2024-01-16' >&2`);
  tool(
    "npm",
    `printf '%s|' "$@"; echo; echo "network=$COREPACK_ENABLE_NETWORK prompt=$COREPACK_ENABLE_DOWNLOAD_PROMPT"`,
  );
  tool("touchme", `touch "${join(home, "ran")}"`);
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const check = (over: Partial<ProjectCheckFields> & { accepted?: boolean } = {}) => ({
  label: "pnpm 11",
  program: "pnpm",
  args: ["--version"],
  expect: { exitCode: 0, stdoutMatches: null, minVersion: "11" },
  fix: "corepack enable pnpm",
  accepted: true,
  ...over,
});

async function setup() {
  const pair = await createBoardAndRunner({
    autoSetUp: false,
    runner: {
      runnerHost: {
        home: () => home,
        operations: [
          projectChecksOperation({
            loginPath: () => Promise.resolve(`${bin}:/usr/bin:/bin`),
            platform: process.platform,
            checkTimeoutMs: 500,
          }),
        ],
      },
    },
  });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const checks = board.integrations.projectChecks;
  const save = (input: SetProjectChecklistInput) => board.services.projects.setChecklist(project.id, input);
  return {
    ...pair,
    project,
    checks,
    save,
    setUp: () => board.integrations.machineProjects.set(machine.id, project.id, "~/Projects/app"),
  };
}

describe.skipIf(!posix)("a project's checks on a machine", () => {
  it("runs only the accepted checks there, without a shell, and says what each found", async () => {
    const { board, machine, project, checks, save, setUp } = await setup();
    save({
      enabled: true,
      checks: [
        check(),
        check({
          label: "Node 24",
          program: "node",
          expect: { exitCode: 0, stdoutMatches: null, minVersion: "24" },
          fix: null,
        }),
        check({
          label: "Java 17",
          program: "java",
          args: ["-version"],
          expect: { exitCode: 0, stdoutMatches: null, minVersion: "17" },
          fix: null,
        }),
        check({ label: "Cargo", program: "nosuchtool-228", fix: "Install Rust with rustup" }),
        check({
          label: "Slow",
          program: "slow",
          args: ["--version"],
          expect: { exitCode: 0, stdoutMatches: null, minVersion: null },
        }),
        check({
          label: "Arguments",
          program: "npm",
          args: ["config", "get", "a.b"],
          expect: { exitCode: 0, stdoutMatches: "^config\\|get\\|a\\.b\\|\\nnetwork=0 prompt=0", minVersion: null },
        }),
        check({ label: "A draft", program: "touchme", args: ["--version"], accepted: false }),
      ],
    });
    await setUp();
    await checks.idle();

    const rows = checks.forMachine(machine.id, project.id)?.rows;
    expect(rows?.map((r) => [r.label, r.state, r.detail])).toEqual([
      ["pnpm 11", "failing", "`pnpm --version` printed 10.2.0; this project needs 11 or later."],
      ["Node 24", "ok", null],
      ["Java 17", "ok", null],
      ["Cargo", "missing", "`nosuchtool-228` isn't on the PATH of a login shell on engine."],
      ["Slow", "unknown", "`slow --version` didn't answer within 15 seconds."],
      ["Arguments", "ok", null],
    ]);
    // A draft never runs; a fix shows only where the check doesn't pass.
    expect(existsSync(join(home, "ran"))).toBe(false);
    expect(rows?.map((r) => r.fix)).toEqual([
      "corepack enable pnpm",
      null,
      null,
      "Install Rust with rustup",
      "corepack enable pnpm",
      null,
    ]);
    // The machine card's row for the project carries them too.
    const view = await board.integrations.machineProjects.view(machine.id);
    expect(view.projects[0]?.checks?.rows).toHaveLength(6);
    expect(checks.view(project.id).machines).toMatchObject([{ machineId: machine.id, name: "engine" }]);
  });

  it("reads an edited check as not checked until it runs again, and shows none while the list is off", async () => {
    const { machine, project, checks, save, setUp } = await setup();
    const saved = save({ enabled: true, checks: [check()] });
    await setUp();
    await checks.idle();
    const id = saved.checklist!.checks[0]!.id;
    expect(checks.forMachine(machine.id, project.id)?.rows[0]?.state).toBe("failing");

    // A lower bar reads at once: the board judges what the machine showed.
    save({
      enabled: true,
      checks: [{ ...check({ expect: { exitCode: 0, stdoutMatches: null, minVersion: "10" } }), id }],
    });
    expect(checks.forMachine(machine.id, project.id)?.rows[0]?.state).toBe("ok");
    // Another program hasn't run there yet.
    save({ enabled: true, checks: [{ ...check({ program: "node" }), id }] });
    expect(checks.forMachine(machine.id, project.id)?.rows[0]).toMatchObject({
      state: "unknown",
      detail: "Not checked yet.",
    });
    checks.runNow(project.id);
    await checks.idle();
    expect(checks.forMachine(machine.id, project.id)?.rows[0]?.state).toBe("ok");

    save({ enabled: false, checks: [{ ...check(), id }] });
    expect(checks.forMachine(machine.id, project.id)).toBeNull();
    expect(checks.view(project.id).machines).toEqual([]);
  });

  it("calls the checklist out of date once the machine's checkout has another stack than it was proposed from", async () => {
    const { board, machine, project, checks, save, setUp } = await setup();
    save({ enabled: true, checks: [check()] });
    const proposedOn = { machineId: machine.id, name: "engine" };
    // As made from a stack the checkout on the machine doesn't have.
    board.services.projects.proposeChecks(project.id, [], { fingerprint: "0000000000000000", proposedOn });
    expect(checks.view(project.id).stale).toBe(false);
    await setUp();
    await checks.idle();
    expect(checks.view(project.id).stale).toBe(true);

    // Proposed again from the stack it has: a run from before says nothing, and the next agrees.
    const app = join(home, "Projects", "app");
    board.services.projects.proposeChecks(project.id, [], { fingerprint: stackFingerprint(app), proposedOn });
    expect(checks.view(project.id).stale).toBe(false);
    checks.runNow(project.id);
    await checks.idle();
    expect(checks.view(project.id).stale).toBe(false);
  });

  it("runs in a folder project's folder on its machine before any of its tasks ran there", async () => {
    const { board, machine, checks } = await setup();
    const folder = join(home, "Projects", "app");
    const notes = board.services.projects.create({ onMachine: { machineId: machine.id, folder } });
    board.services.projects.setChecklist(notes.id, { enabled: true, checks: [check()] });
    checks.runNow(notes.id);
    await checks.idle();
    expect(checks.forMachine(machine.id, notes.id)).toMatchObject({
      error: null,
      rows: [{ label: "pnpm 11", state: "failing" }],
    });
  });

  it("says why it couldn't run on a machine whose version doesn't know the checks", async () => {
    const pair = await createBoardAndRunner({
      autoSetUp: false,
      runner: { runnerHost: { home: () => home, operations: [] } },
    });
    stops.push(pair.stop);
    const project = pair.board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    pair.board.services.projects.setChecklist(project.id, { enabled: true, checks: [check()] });
    await pair.board.integrations.machineProjects.set(pair.machine.id, project.id, "~/Projects/app");
    await pair.board.integrations.projectChecks.idle();
    expect(pair.board.integrations.projectChecks.forMachine(pair.machine.id, project.id)).toMatchObject({
      checkedAt: null,
      error: expect.stringContaining('doesn\'t know the operation "project.checks"; update it'),
    });
  });
});

describe("finding and starting a check's program", () => {
  it("looks a bare name up on the PATH it was given, and a Windows shim through cmd.exe", () => {
    const dir = mkdtempSync(join(tmpdir(), "resolve-"));
    try {
      // Windows' file names don't care about case; this one matches PATHEXT's here too.
      writeFileSync(join(dir, "pnpm.CMD"), "@echo 11.2.0\r\n");
      // On Windows the extension is found from PATHEXT; a file there needs no execute bit.
      const file = resolveProgram("pnpm", dir, "win32", ".EXE;.CMD");
      expect(file).toBe(join(dir, "pnpm.CMD"));
      expect(checkInvocation(file!, ["--version"], { platform: "win32", comSpec: "C:\\Windows\\cmd.exe" })).toEqual({
        exe: "C:\\Windows\\cmd.exe",
        args: ["/d", "/c", file, "--version"],
      });
      expect(resolveProgram("node", dir, "win32", ".EXE;.CMD")).toBeNull();
      expect(checkInvocation("/usr/bin/node", ["-v"], { platform: "linux" })).toEqual({
        exe: "/usr/bin/node",
        args: ["-v"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps corepack from downloading and nothing from prompting", () => {
    expect(checkEnvironment("/bin")).toMatchObject({
      PATH: "/bin",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      COREPACK_ENABLE_NETWORK: "0",
      COREPACK_ENABLE_AUTO_PIN: "0",
    });
  });
});
