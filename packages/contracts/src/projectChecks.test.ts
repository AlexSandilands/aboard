import { describe, expect, it } from "vitest";
import {
  checkRefusal,
  editChecklist,
  evaluateCheck,
  firstVersion,
  PROJECT_CHECKS_OPERATION,
  ProjectCheckFields,
  proposeChecks,
  runnableChecks,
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
  const refused = (program: string, ...args: string[]) => checkRefusal(program, args);
  it("never runs a file from the checkout, the project's scripts, code it is given or a downloaded package", () => {
    expect(refused("npx", "-y", "cowsay")).toMatchObject({ field: "program" });
    expect(refused("pnpx", "x")).toMatchObject({ field: "program" });
    expect(refused("uvx.exe", "ruff")).toMatchObject({ field: "program" });
    expect(refused("node", "check.js")).toEqual({ field: "args", why: "can't name a file to run (check.js)" });
    expect(refused("python3", "env.py")).toMatchObject({ field: "args" });
    expect(refused("node", "-e", "process.exit")).toEqual({
      field: "args",
      why: "can't include -e, which runs code it is given",
    });
    expect(refused("node", "--require=foo")).toMatchObject({ field: "args" });
    expect(refused("python3", "-m", "pytest")).toMatchObject({ field: "args" });
    expect(refused("pnpm", "exec", "playwright", "--version")).toEqual({
      field: "args",
      why: "can't ask pnpm to exec: a check only asks a tool about itself (--version, config, list)",
    });
    const asked: Array<[string, string]> = [
      ["pnpm", "dlx"],
      ["npm", "run"],
      ["yarn", "test"],
      ["cargo", "build"],
      ["go", "generate"],
      ["uv", "sync"],
      ["pip", "install"],
    ];
    expect(asked.filter(([program, arg]) => refused(program, arg) === null)).toEqual([]);
  });

  it("lets a tool report on itself", () => {
    expect(refused("pnpm", "--version")).toBeNull();
    expect(refused("go", "version")).toBeNull();
    expect(refused("npm", "config", "get", "prefix")).toBeNull();
    expect(refused("node", "--version")).toBeNull();
    expect(refused("git", "--version")).toBeNull();
    expect(refused("playwright", "--version")).toBeNull();
  });

  it("holds the user's checks, the stored list and the machine's operation to it", () => {
    const bad = { ...fields(), args: ["exec", "playwright"] };
    expect(ProjectCheckFields.safeParse(bad).success).toBe(false);
    expect(SetProjectChecklistInput.safeParse({ enabled: true, checks: [{ ...bad, accepted: true }] }).success).toBe(
      false,
    );
    expect(
      PROJECT_CHECKS_OPERATION.args.safeParse({ checks: [{ id: "a", program: "npx", args: ["-y", "x"] }] }).success,
    ).toBe(false);
  });
});

describe("a check's fields", () => {
  it("take a bare program and plain arguments only", () => {
    expect(ProjectCheckFields.safeParse(fields()).success).toBe(true);
    const programs = ["./node_modules/.bin/pnpm", "/usr/bin/node", "pnpm --version", "C:\\node.exe", "-x"];
    expect(programs.filter((program) => ProjectCheckFields.safeParse(fields({ program })).success)).toEqual([]);
    const args = ["$(touch x)", "`id`", "a b", "*", "a;b", "a|b", "a&b", "'x'", '"x"', "%PATH%", "^x", ">out"];
    expect(args.filter((arg) => ProjectCheckFields.safeParse(fields({ args: [arg] })).success)).toEqual([]);
    expect(ProjectCheckFields.safeParse(fields({ program: "git", args: ["--version", "a=b,c@1:3"] })).success).toBe(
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
    expect(evaluateCheck(check, ran({ stdout: "no digits here" }), "engine")).toMatchObject({ state: "failing" });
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
      "fp1",
      nextId,
    );
    expect(first).toMatchObject({ enabled: true, generatedAt: "t1", fingerprint: "fp1" });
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
      "fp2",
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
    const current = { enabled: true, checks: full, generatedAt: null, fingerprint: null };
    const { checklist, capped } = proposeChecks(
      current,
      [fields({ program: "x1" }), fields({ program: "x2" }), fields({ program: "x3" })],
      "t",
      null,
      nextId,
    );
    expect(checklist.checks).toHaveLength(20);
    expect(checklist.checks.at(-1)).toMatchObject({ program: "x1", accepted: false });
    expect(capped).toBe(2);
  });

  it("runs only accepted checks, and none while the checklist is off", () => {
    const { checklist: list } = proposeChecks(null, [fields(), fields({ program: "node" })], "t", null, nextId);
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
    const edited = editChecklist(
      { enabled: true, checks: [], generatedAt: "t", fingerprint: "fp" },
      input,
      () => "new",
    );
    expect(edited.checks.map((c) => c.id)).toEqual(["keep", "new", "new"]);
    expect(edited).toMatchObject({ generatedAt: "t", fingerprint: "fp" });
  });
});
