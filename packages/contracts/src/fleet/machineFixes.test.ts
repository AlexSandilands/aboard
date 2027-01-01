import { describe, expect, it } from "vitest";
import { fixPlan, MachineFixId } from "./machineFixes.ts";
import { fixOffer, machineReadiness, type ReadinessRow } from "./machineReadiness.ts";
import type { Machine, MachineOs, MachineReadinessItem } from "./fleet.ts";

const os = (packageManager: MachineOs["packageManager"], id = "linux"): MachineOs => ({
  id,
  name: null,
  packageManager,
});

describe("which fixes the board may have a machine run", () => {
  it("leaves to the user what needs sudo, an unknown package manager, or Windows", () => {
    expect(fixPlan("install-tmux", os("apt"))).toEqual({
      kind: "yours",
      command: "sudo apt install tmux",
      reason: "sudo",
    });
    expect(fixPlan("install-gh", os("pacman"))).toMatchObject({ command: "sudo pacman -S github-cli", reason: "sudo" });
    expect(fixPlan("install-tmux", os(null))).toEqual({ kind: "yours", command: null, reason: "no-package-manager" });
    expect(fixPlan("install-codex", os(null, "windows"))).toMatchObject({ kind: "yours", reason: "windows" });
  });

  it("knows no fix outside its list", () => {
    expect(MachineFixId.safeParse("rm -rf ~").success).toBe(false);
    expect(MachineFixId.safeParse("install-curl").success).toBe(false);
  });
});

const item = (id: string, state: MachineReadinessItem["state"]): MachineReadinessItem => ({
  id,
  group: "cli",
  state,
  detail: null,
  fix: null,
});

type FixMachine = Parameters<typeof fixOffer>[0] & Parameters<typeof machineReadiness>[0];
const engine = (over: Partial<Machine> = {}): FixMachine => ({
  name: "engine",
  version: "1.4.2",
  connection: "connected",
  logins: [
    { name: "claude", state: "ok", detail: null },
    { name: "gh", state: "ok", detail: null },
    { name: "git", state: "logged-out", detail: null },
  ],
  pushes: null,
  t3: null,
  os: os("apt", "ubuntu"),
  readiness: [item("tmux", "missing"), item("cli:claude-code", "ok"), item("cli:codex", "missing")],
  fixes: { sudo: "asks" },
  ...over,
});

const row = (m: FixMachine, id: string): ReadinessRow => {
  const found = machineReadiness(m, ["claude-code", "codex"])
    .groups.flatMap((g) => g.rows)
    .find((r) => r.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};

describe("what the card offers to fix", () => {
  it("never offers the agent where sudo works without a password, or nobody can tell", () => {
    const passwordless = engine({ fixes: { sudo: "passwordless" } });
    expect(fixOffer(passwordless, row(passwordless, "tmux"))).toEqual({
      command: null,
      agent: false,
      agentOff: "engine can become root without a password, so an agent there could run anything as root",
    });
    const unknown = engine({ fixes: { sudo: null } });
    expect(fixOffer(unknown, row(unknown, "tmux")).agent).toBe(false);
  });
});
