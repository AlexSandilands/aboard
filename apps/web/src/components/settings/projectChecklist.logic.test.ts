import type { MachineProjectChecks, MachineProjectView, ProjectChecklist } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  checklistInput,
  checksBadge,
  EMPTY_FORM,
  expectWords,
  formOf,
  projectNeeds,
  readForm,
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
      error: "Arguments can't ask pnpm to exec: a check only asks a tool about itself (--version, config, list).",
    });
    expect(readForm({ ...formOf(pnpm), program: "npx" })).toEqual({
      error: "Program can't be npx, which downloads packages and runs them.",
    });
    expect(readForm({ ...formOf(pnpm), exitCode: "x" })).toEqual({ error: "Exit code isn't a number." });
    expect(readForm({ ...formOf(pnpm), minVersion: ">=11" })).toEqual({
      error: "Lowest version is a version like 24 or 11.2.",
    });
  });

  it("says what a run must show", () => {
    expect(expectWords(pnpm.expect)).toBe("exits 0 and prints 11 or later");
    expect(expectWords({ exitCode: 1, minVersion: null, stdoutMatches: "^ok" })).toBe(
      "exits 1 and prints a match for /^ok/",
    );
  });
});

describe("saving", () => {
  it("sends the whole list after the change, keeping ids", () => {
    const list: ProjectChecklist = {
      enabled: true,
      checks: [{ ...pnpm, id: "a", accepted: false }],
      generatedAt: "t",
      fingerprint: "f",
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
      },
    ]);
  });
});
