import {
  verifyFilePath,
  type MachineProjectChecks,
  type LastVerifyRun,
  type MachineProjectView,
  type ProjectChecklist,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  checklistInput,
  checksBadge,
  EMPTY_FORM,
  formOf,
  lastVerifyView,
  projectNeeds,
  proposedLine,
  readForm,
  verifyStepView,
} from "./projectChecklist.logic";

const pnpm = {
  label: "pnpm 11",
  program: "pnpm",
  args: ["--version"],
  expect: { exitCode: 0, minVersion: "11", stdoutMatches: null },
  fix: "corepack enable pnpm",
};

describe("the edit form", () => {
  it("reads back what it was filled from", () => {
    expect(readForm(formOf(pnpm))).toEqual({ fields: pnpm });
    expect(readForm({ ...EMPTY_FORM, label: "Node", program: "node", exitCode: "" })).toEqual({
      fields: {
        label: "Node",
        program: "node",
        args: ["--version"],
        expect: { exitCode: 0, minVersion: null, stdoutMatches: null },
        fix: null,
      },
    });
  });

  it("names the field that is wrong", () => {
    expect(readForm({ ...formOf(pnpm), program: "./pnpm" })).toEqual({
      error: "Program is a program's name, found on the PATH (no folder, no spaces).",
    });
    expect(readForm({ ...formOf(pnpm), args: "--version $(id)" })).toEqual({
      error: "Arguments is a plain argument: letters, digits and . _ : = @ + , -.",
    });
    expect(readForm({ ...formOf(pnpm), label: " " })).toEqual({ error: "Name can't be empty." });
    expect(readForm({ ...formOf(pnpm), args: "exec playwright --version" })).toEqual({
      error:
        "Arguments can only ask a tool for its version (--version) or a package manager for a setting (config get <name>).",
    });
    expect(readForm({ ...formOf(pnpm), exitCode: "x" })).toEqual({ error: "Exit code isn't a number." });
    expect(readForm({ ...formOf(pnpm), minVersion: ">=11" })).toEqual({
      error: "Lowest version is a version like 24 or 11.2.",
    });
  });
});

describe("saving", () => {
  it("sends the whole list after the change, keeping ids", () => {
    const list: ProjectChecklist = {
      enabled: true,
      checks: [{ ...pnpm, id: "a", accepted: false }],
      generatedAt: "t",
      fingerprint: "f",
      proposedOn: null,
      suggestedVerify: null,
      verifyFile: null,
      lastVerify: null,
    };
    expect(checklistInput(list, (checks) => checks.map((c) => ({ ...c, accepted: true })))).toEqual({
      enabled: true,
      checks: [{ ...pnpm, id: "a", accepted: true }],
    });
    expect(checklistInput(null, (checks) => [...checks, { ...pnpm, accepted: true }])).toEqual({
      enabled: true,
      checks: [{ ...pnpm, accepted: true }],
    });
    expect(checklistInput(list, undefined, false).enabled).toBe(false);
  });
});

describe("where the checklist came from", () => {
  const list: ProjectChecklist = {
    enabled: true,
    checks: [],
    generatedAt: "2026-12-17T10:00:00.000Z",
    fingerprint: "f",
    proposedOn: { machineId: "m1", name: "engine" },
    suggestedVerify: null,
    verifyFile: null,
    lastVerify: null,
  };
  const ago = () => "3 hours ago";

  it("says which machine's checkout the agent read, and when", () => {
    expect(proposedLine(list, ago)).toBe("Proposed by an agent from engine's checkout 3 hours ago.");
    expect(proposedLine({ ...list, proposedOn: null }, ago)).toBe("Proposed by an agent 3 hours ago.");
    expect(proposedLine({ ...list, generatedAt: null }, ago)).toBeNull();
    expect(proposedLine(null, ago)).toBeNull();
  });

  it("shows the repository's verify file, why it isn't one, or the file to commit", () => {
    expect(verifyStepView(list)).toBeNull();
    const path = verifyFilePath();
    expect(
      verifyStepView({
        ...list,
        verifyFile: { path, step: { command: ["make", "test"], timeoutMinutes: 20 }, error: null },
      }),
    ).toEqual({
      kind: "committed",
      path,
      command: "make test",
      timeoutMinutes: 20,
      found: "in engine's checkout",
    });
    expect(verifyStepView({ ...list, verifyFile: { path, step: null, error: "bad" } })).toEqual({
      kind: "invalid",
      path,
      error: "bad",
      found: "in engine's checkout",
    });
    const suggested = verifyStepView({
      ...list,
      suggestedVerify: { command: ["pnpm", "check"], timeoutMinutes: 30, why: "CI runs it" },
    });
    expect(suggested).toMatchObject({ kind: "suggested", path, command: "pnpm check", why: "CI runs it" });
    expect(suggested?.kind === "suggested" && JSON.parse(suggested.file)).toEqual({
      command: ["pnpm", "check"],
      timeoutMinutes: 30,
    });
  });

  // Review PRs' last base-merge check read the file at a PR's merged head, which is newer than the proposal.
  const lastVerify = (run: LastVerifyRun["run"], at = "2026-12-17T12:00:00.000Z"): ProjectChecklist => ({
    ...list,
    generatedAt: "2026-12-16T12:00:00.000Z",
    verifyFile: { path: verifyFilePath(), step: { command: ["make", "test"], timeoutMinutes: 20 }, error: null },
    lastVerify: { at, machine: { machineId: "m-2", name: "desk" }, branch: "feat/thing", pr: 7, run },
  });
  const ran = (over: Partial<Extract<LastVerifyRun["run"], { declared: true }>> = {}): LastVerifyRun["run"] => ({
    declared: true,
    command: ["pnpm", "check"],
    ok: true,
    exitCode: 0,
    timedOut: false,
    durationMs: 6 * 60_000,
    tail: "",
    ...over,
  });

  it("shows the verify step as the newest base-merge check found it, and where", () => {
    expect(verifyStepView(lastVerify(ran()))).toEqual({
      kind: "committed",
      path: verifyFilePath(),
      command: "pnpm check",
      timeoutMinutes: null,
      found: "at PR #7's merged head on desk (feat/thing)",
    });
    expect(verifyStepView(lastVerify({ declared: false }))).toMatchObject({ kind: "none" });
    // A proposal since is newer: it says what the repository has.
    expect(verifyStepView(lastVerify(ran(), "2026-12-15T12:00:00.000Z"))).toMatchObject({
      command: "make test",
      found: "in engine's checkout",
    });
  });

  it("says how the verify step last went on a merged branch, with its output when it failed", () => {
    expect(lastVerifyView(lastVerify(ran()), ago)).toEqual({
      ok: true,
      line: "Last run on a merged branch: passed in 6m, on desk for PR #7 (feat/thing), 3 hours ago.",
      tail: null,
    });
    expect(lastVerifyView(lastVerify(ran({ ok: false, exitCode: 1, tail: "2 failed\n" })), ago)).toMatchObject({
      ok: false,
      line: expect.stringContaining("failed (exit 1) after 6m"),
      tail: "2 failed",
    });
    expect(lastVerifyView(lastVerify(ran({ ok: false, exitCode: null, timedOut: true })), ago)?.line).toContain(
      "timed out after 6m",
    );
    expect(lastVerifyView(lastVerify({ declared: false }), ago)).toBeNull();
    expect(lastVerifyView(list, ago)).toBeNull();
  });
});

const checks = (over: Partial<MachineProjectChecks> = {}): MachineProjectChecks => ({
  rows: [
    {
      id: "a",
      label: "pnpm 11",
      command: "pnpm --version",
      state: "missing",
      detail: "not there",
      fix: "corepack enable pnpm",
    },
    { id: "b", label: "Node 24", command: "node --version", state: "ok", detail: null, fix: null },
  ],
  checkedAt: "2026-11-29T10:00:00.000Z",
  running: false,
  error: null,
  ...over,
});

describe("on the machine card", () => {
  it("sums a project's checks up in a badge", () => {
    expect(checksBadge(checks())).toEqual({ tone: "warning", label: "1 of 2 checks pass" });
    const ok = checks().rows.map((r) => ({ ...r, state: "ok" as const }));
    expect(checksBadge(checks({ rows: ok }))).toEqual({ tone: "success", label: "2 checks pass" });
    const unknown = checks().rows.map((r) => ({ ...r, state: "unknown" as const }));
    expect(checksBadge(checks({ rows: unknown, checkedAt: null }))).toEqual({
      tone: "outline",
      label: "Checks not run yet",
    });
    expect(checksBadge(checks({ rows: unknown, running: true })).label).toBe("Checking…");
    expect(checksBadge(checks({ rows: unknown, checkedAt: null, error: "update it" }))).toEqual({
      tone: "error",
      label: "Checks couldn't run",
    });
  });

  it("lists every project's failing checks for Needs you, named with the project", () => {
    const project = { projectId: "p", title: "aboard", checks: checks() } as MachineProjectView;
    expect(projectNeeds([project, { ...project, projectId: "q", checks: null }])).toEqual([
      {
        id: "project:p:a",
        group: "cli",
        name: "pnpm 11",
        state: "missing",
        words: "Missing · aboard",
        detail: "not there",
        fix: { command: "corepack enable pnpm", where: "machine" },
        fixId: null,
      },
    ]);
  });
});
