import { describe, expect, it } from "vitest";
import {
  checkRefusal,
  readChecklist,
  editChecklist,
  evaluateCheck,
  firstVersion,
  PROJECT_CHECKS_OPERATION,
  ProjectCheckFields,
  proposeChecks,
  runnableChecks,
  ProjectChecklist,
  SetProjectChecklistInput,
  versionAtLeast,
  type ObservedCheck,
  type ProjectCheck,
  type ProjectCheckFields as Fields,
} from "./projectChecks.ts";

const fields = (over: Partial<Fields> = {}): Fields => ({
  label: "pnpm 11",
  program: "pnpm",
  args: ["--version"],
  expect: { exitCode: 0, stdoutMatches: null, minVersion: "11" },
  fix: "corepack enable pnpm",
  ...over,
});

const ran = (over: Partial<ObservedCheck> = {}): ObservedCheck => ({
  id: "c1",
  found: true,
  exitCode: 0,
  timedOut: false,
  stdout: "11.2.0\n",
  output: "11.2.0\n",
  ...over,
});

let n = 0;
const nextId = () => `id${++n}`;

describe("what a check may run", () => {
  const allowed = (program: string, ...args: string[]) => checkRefusal(program, args) === null;

  it("only asks a tool for its version, or a package manager for a setting", () => {
    const ok: Array<[string, ...string[]]> = [
      ["node", "--version"],
      ["pnpm", "--version"],
      ["java", "-version"],
      ["go", "version"],
      ["pnpm.cmd", "--version"],
      ["npm", "config", "get", "prefix"],
    ];
    expect(ok.filter(([program, ...args]) => !allowed(program, ...args))).toEqual([]);
  });

  it("never runs a target, a script, the tests, code it is given or an install", () => {
    const attempts: Array<[string, ...string[]]> = [
      ["make"],
      ["yarn"],
      ["make", "version"],
      ["rake", "version"],
      ["pytest", "-v"],
      ["node", "-v"],
      ["node", "build"],
      ["node", "--run", "build"],
      ["node", "check.js"],
      ["node", "-e", "process.exit"],
      ["python3", "-mpip", "install", "x"],
      ["pnpm", "exec", "playwright", "--version"],
      ["pnpm", "dlx", "x"],
      ["npx", "-y", "cowsay"],
      ["pnpm", "env", "use", "--global", "24"],
      ["npm", "config", "set", "prefix", "x"],
      ["go", "env", "-w", "GOFLAGS=x"],
      ["git", "config", "get", "user.name"],
      ["npm", "config", "get", "prefix", "extra"],
      ["node", "--version", "build"],
    ];
    expect(attempts.filter(([program, ...args]) => allowed(program, ...args))).toEqual([]);
  });

  it("holds the user's checks, the stored list and the machine's operation to it", () => {
    const bad = { ...fields(), args: ["exec", "playwright"] };
    expect(ProjectCheckFields.safeParse(bad).success).toBe(false);
    expect(SetProjectChecklistInput.safeParse({ enabled: true, checks: [{ ...bad, accepted: true }] }).success).toBe(
      false,
    );
    expect(
      PROJECT_CHECKS_OPERATION.args.safeParse({ checks: [{ id: "a", program: "make", args: ["version"] }] }).success,
    ).toBe(false);
  });

  it("keeps the rest of a stored list when one of its checks no longer keeps the rules", () => {
    const stored = {
      enabled: true,
      checks: [
        { ...fields(), id: "a", accepted: true },
        { ...fields({ program: "make", args: [] }), id: "b", accepted: true },
      ],
      generatedAt: "t",
      fingerprint: "f",
    };
    expect(readChecklist(stored)?.checks.map((c) => c.id)).toEqual(["a"]);
    // One stored before machines proposed reads as proposed on none, with no verify step.
    expect(readChecklist(stored)).toMatchObject({ proposedOn: null, suggestedVerify: null, verifyFile: null });
    expect(readChecklist({ nonsense: true })).toBeNull();
    expect(readChecklist(null)).toBeNull();
  });
});

describe("a check's fields", () => {
  it("take a bare program and plain arguments only", () => {
    expect(ProjectCheckFields.safeParse(fields()).success).toBe(true);
    const programs = ["./node_modules/.bin/pnpm", "/usr/bin/node", "pnpm --version", "C:\\node.exe", "-x"];
    expect(programs.filter((program) => ProjectCheckFields.safeParse(fields({ program })).success)).toEqual([]);
    const args = ["$(touch x)", "`id`", "a b", "*", "a;b", "a|b", "a&b", "'x'", '"x"', "%PATH%", "^x", ">out"];
    expect(args.filter((arg) => ProjectCheckFields.safeParse(fields({ args: [arg] })).success)).toEqual([]);
    expect(ProjectCheckFields.safeParse(fields({ program: "npm", args: ["config", "get", "a.b:c@1"] })).success).toBe(
      true,
    );
  });

  it("refuse an expectation that isn't a regular expression or a version", () => {
    expect(
      ProjectCheckFields.safeParse(fields({ expect: { exitCode: 0, stdoutMatches: "(", minVersion: null } })).success,
    ).toBe(false);
    expect(
      ProjectCheckFields.safeParse(fields({ expect: { exitCode: 0, stdoutMatches: null, minVersion: ">=24" } }))
        .success,
    ).toBe(false);
  });
});

describe("project.checks", () => {
  it("takes at most 20 checks, each with the same rules, from the board and on the machine", () => {
    const one = { id: "a", program: "node", args: ["--version"] };
    expect(PROJECT_CHECKS_OPERATION.args.safeParse({ checks: Array.from({ length: 20 }, () => one) }).success).toBe(
      true,
    );
    expect(PROJECT_CHECKS_OPERATION.args.safeParse({ checks: Array.from({ length: 21 }, () => one) }).success).toBe(
      false,
    );
    expect(PROJECT_CHECKS_OPERATION.args.safeParse({ checks: [{ ...one, args: ["$HOME"] }] }).success).toBe(false);
    expect(PROJECT_CHECKS_OPERATION.args.safeParse({ checks: [] }).success).toBe(false);
  });
});

describe("judging a run", () => {
  const check = fields();
  it("passes a version at or above the one needed", () => {
    expect(evaluateCheck(check, ran(), "engine")).toEqual({ state: "ok", detail: null });
    expect(evaluateCheck(check, ran({ stdout: "pnpm 11.0.0" }), "engine").state).toBe("ok");
  });

  it("says what is missing, failing or didn't answer, and why", () => {
    expect(evaluateCheck(check, ran({ found: false, exitCode: null }), "engine")).toEqual({
      state: "missing",
      detail: "`pnpm` isn't on the PATH of a login shell on engine.",
    });
    expect(evaluateCheck(check, ran({ stdout: "10.2.0" }), "engine")).toEqual({
      state: "failing",
      detail: "`pnpm --version` printed 10.2.0; this project needs 11 or later.",
    });
    expect(
      evaluateCheck(check, ran({ exitCode: 1, output: "Internal Error: corepack can't download pnpm\n" }), "engine"),
    ).toEqual({ state: "failing", detail: "`pnpm --version` exited 1: Internal Error: corepack can't download pnpm" });
    expect(evaluateCheck(check, ran({ exitCode: null, timedOut: true }), "engine").state).toBe("unknown");
    expect(evaluateCheck(check, ran({ stdout: "no digits here", output: "no digits here" }), "engine")).toMatchObject({
      state: "failing",
    });
  });

  it("reads a version a tool prints on stderr, as java -version does", () => {
    const java = fields({
      label: "Java 17",
      program: "java",
      args: ["-version"],
      expect: { exitCode: 0, stdoutMatches: null, minVersion: "17" },
    });
    const stderr = 'openjdk version "21.0.2" 2024-01-16\nOpenJDK Runtime Environment (build 21.0.2+13)\n';
    expect(evaluateCheck(java, ran({ stdout: "", output: stderr }), "engine")).toEqual({ state: "ok", detail: null });
    expect(evaluateCheck(java, ran({ stdout: "", output: 'openjdk version "11.0.22"\n' }), "engine")).toEqual({
      state: "failing",
      detail: "`java -version` printed 11.0.22; this project needs 17 or later.",
    });
    const re = { ...java, expect: { exitCode: 0, stdoutMatches: "openjdk", minVersion: null } };
    expect(evaluateCheck(re, ran({ stdout: "", output: stderr }), "engine").state).toBe("ok");
    // stdout still comes first when it has a version.
    expect(evaluateCheck(java, ran({ stdout: "17.0.1", output: "warning 9.9\n17.0.1" }), "engine").state).toBe("ok");
  });

  it("matches a regular expression against what it printed", () => {
    const re = fields({ expect: { exitCode: 0, stdoutMatches: "^v2[4-9]\\.", minVersion: null } });
    expect(evaluateCheck(re, ran({ stdout: "v24.1.0" }), "engine").state).toBe("ok");
    expect(evaluateCheck(re, ran({ stdout: "v22.3.0" }), "engine").detail).toBe(
      '`pnpm --version` printed "v22.3.0", which doesn\'t match /^v2[4-9]\\./.',
    );
  });

  it("compares versions part by part", () => {
    expect(firstVersion("node v24.11.1")).toEqual([24, 11, 1]);
    expect(firstVersion("none")).toBeNull();
    expect(versionAtLeast([24, 0, 0], "24")).toBe(true);
    expect(versionAtLeast([23, 99], "24")).toBe(false);
    expect(versionAtLeast([11, 2], "11.10")).toBe(false);
    expect(versionAtLeast([11, 10, 1], "11.10")).toBe(true);
  });
});

describe("changing a checklist", () => {
  it("keeps the user's accepted checks and replaces the drafts when the agent proposes again", () => {
    const { checklist: first } = proposeChecks(
      null,
      [fields(), fields({ label: "Node", program: "node", fix: null })],
      "t1",
      { fingerprint: "fp1", proposedOn: { machineId: "m1", name: "engine" } },
      nextId,
    );
    expect(first).toMatchObject({
      enabled: true,
      generatedAt: "t1",
      fingerprint: "fp1",
      proposedOn: { machineId: "m1", name: "engine" },
      suggestedVerify: null,
      verifyFile: null,
    });
    expect(first.checks.map((c) => [c.program, c.accepted])).toEqual([
      ["pnpm", false],
      ["node", false],
    ]);
    // The user accepts pnpm and leaves node a draft.
    const accepted: ProjectCheck[] = first.checks.map((c) => (c.program === "pnpm" ? { ...c, accepted: true } : c));
    const { checklist: again } = proposeChecks(
      { ...first, checks: accepted },
      [fields(), fields({ program: "cargo" })],
      "t2",
      { fingerprint: "fp2" },
      nextId,
    );
    expect(again.checks.map((c) => [c.program, c.accepted])).toEqual([
      ["pnpm", true],
      ["cargo", false],
    ]);
    expect(again.checks[0]!.id).toBe(accepted[0]!.id);
  });

  it("adds only what fits in the list, and says how many didn't", () => {
    const full = Array.from({ length: 19 }, (_, i): ProjectCheck => ({
      ...fields({ program: `tool${i}` }),
      id: `a${i}`,
      accepted: true,
    }));
    const current = ProjectChecklist.parse({ enabled: true, checks: full, generatedAt: null, fingerprint: null });
    const { checklist, capped } = proposeChecks(
      current,
      [fields({ program: "x1" }), fields({ program: "x2" }), fields({ program: "x3" })],
      "t",
      { fingerprint: null },
      nextId,
    );
    expect(checklist.checks).toHaveLength(20);
    expect(checklist.checks.at(-1)).toMatchObject({ program: "x1", accepted: false });
    expect(capped).toBe(2);
  });

  it("runs only accepted checks, and none while the checklist is off", () => {
    const { checklist: list } = proposeChecks(
      null,
      [fields(), fields({ program: "node" })],
      "t",
      { fingerprint: null },
      nextId,
    );
    expect(runnableChecks(list)).toEqual([]);
    const one = { ...list, checks: list.checks.map((c, i) => ({ ...c, accepted: i === 0 })) };
    expect(runnableChecks(one).map((c) => c.program)).toEqual(["pnpm"]);
    expect(runnableChecks({ ...one, enabled: false })).toEqual([]);
    expect(runnableChecks(null)).toEqual([]);
  });

  it("gives a new check an id, and a copied row a new one, keeping where the agent's came from", () => {
    const input = SetProjectChecklistInput.parse({
      enabled: true,
      checks: [
        { ...fields(), id: "keep", accepted: true },
        { ...fields({ program: "node" }), id: "keep", accepted: true },
        { ...fields({ program: "uv" }), accepted: false },
      ],
    });
    const suggestedVerify = { command: ["pnpm", "check"], timeoutMinutes: 20, why: "CI runs it" };
    const edited = editChecklist(
      ProjectChecklist.parse({
        enabled: true,
        checks: [],
        generatedAt: "t",
        fingerprint: "fp",
        proposedOn: { machineId: "m1", name: "engine" },
        suggestedVerify,
      }),
      input,
      () => "new",
    );
    expect(edited.checks.map((c) => c.id)).toEqual(["keep", "new", "new"]);
    expect(edited).toMatchObject({
      generatedAt: "t",
      fingerprint: "fp",
      proposedOn: { name: "engine" },
      suggestedVerify,
      verifyFile: null,
    });
  });
});
