import {
  machineReadiness,
  type Machine,
  type MachineFixProgress,
  type MachineReadinessItem,
  type ReadinessRow,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fixFor, fixStatus } from "./fixes.logic";

const item = (id: string, state: MachineReadinessItem["state"]): MachineReadinessItem => ({
  id,
  group: "cli",
  state,
  detail: null,
  fix: null,
});

type FixMachine = Parameters<typeof machineReadiness>[0];
const engine = (over: Partial<Machine> = {}): FixMachine => ({
  name: "engine",
  version: "1.4.2",
  connection: "connected",
  logins: [
    { name: "claude", state: "ok", detail: null },
    { name: "gh", state: "logged-out", detail: null },
  ],
  pushes: null,
  t3: null,
  os: { id: "ubuntu", name: "Ubuntu", packageManager: "apt" },
  readiness: [
    { ...item("tmux", "missing"), fix: { command: "sudo apt install tmux", where: "machine" } },
    { ...item("cli:codex", "missing"), fix: { command: "npm install -g @openai/codex", where: "machine" } },
  ],
  ...over,
});

const rowOf = (m: FixMachine, id: string): ReadinessRow =>
  machineReadiness(m, ["codex"])
    .groups.flatMap((g) => g.rows)
    .find((r) => r.id === id)!;

const progress = (over: Partial<MachineFixProgress>): MachineFixProgress => ({
  fix: "install-codex",
  mode: "command",
  state: "running",
  output: null,
  error: null,
  verified: null,
  commandFailed: false,
  startedAt: "2026-11-29T10:00:00Z",
  endedAt: null,
  ...over,
});

describe("how a fix reads on its row", () => {
  it("says it is running, and how it ended", () => {
    expect(fixStatus(progress({}))).toEqual({ tone: "running", text: "Fixing…" });
    expect(fixStatus(progress({ mode: "agent" })).text).toBe("Claude Code is working on it…");
    expect(fixStatus(progress({ state: "done", verified: true }))).toEqual({ tone: "done", text: "Fixed" });
    expect(fixStatus(progress({ state: "failed", error: "It exited 243" })).text).toBe("Fix failed: it exited 243");
  });

  it("doesn't show a CLI's install on its login, which still needs the user", () => {
    const m = engine({ logins: [{ name: "codex", state: "logged-out", detail: null }] });
    const login = rowOf(m, "login:codex");
    expect(fixFor(login, [progress({ state: "running" })])).toBeNull();
    expect(fixFor(rowOf(m, "cli:codex"), [progress({ state: "running" })])?.fix).toBe("install-codex");
  });
});

describe("the T3 link repair", () => {
  const broken = (state: MachineReadinessItem["state"]) =>
    engine({
      t3: { state: "connected", detail: null },
      readiness: [{ ...item("t3:antigravity-links", state), group: "t3" }],
    });
  const linksRow = (m: FixMachine) =>
    machineReadiness(m, ["t3-code"])
      .groups.flatMap((g) => g.rows)
      .find((r) => r.id === "t3:antigravity-links")!;

  it("is found for its row once the links pass too, worded as a repair", () => {
    const m = broken("ok");
    const done = progress({ fix: "repair-t3-antigravity-links", state: "done", verified: true });
    expect(fixFor(linksRow(m), [done])).toBe(done);
    expect(fixStatus(done)).toEqual({ tone: "done", text: "Repaired" });
    expect(fixStatus(progress({ fix: "repair-t3-antigravity-links" })).text).toBe("Repairing…");
  });
});
