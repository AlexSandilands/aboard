import { describe, expect, it } from "vitest";
import {
  checkRefusal,
  PROJECT_CHECKS_OPERATION,
  ProjectCheckFields,
  proposeChecks,
  runnableChecks,
  SetProjectChecklistInput,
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

let n = 0;
const nextId = () => `id${++n}`;

describe("what a check may run", () => {
  const allowed = (program: string, ...args: string[]) => checkRefusal(program, args) === null;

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
});

describe("changing a checklist", () => {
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
});
