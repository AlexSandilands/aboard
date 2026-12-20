import { describe, expect, it } from "vitest";
import { fixPlan, fixTitle, fixVerifyCommand, MachineFixId } from "./machineFixes.ts";
import { fixOffer, machineReadiness, type ReadinessRow } from "./machineReadiness.ts";
import type { Machine, MachineOs, MachineReadinessItem } from "./fleet.ts";

const os = (packageManager: MachineOs["packageManager"], id = "linux"): MachineOs => ({
  id,
  name: null,
  packageManager,
});

describe("which fixes the board may have a machine run", () => {
  it("runs Homebrew, npm and gh's git setup, which need no sudo", () => {
    expect(fixPlan("install-tmux", os("brew", "macos"))).toEqual({
      kind: "run",
      command: "brew install tmux",
      argv: ["brew", "install", "tmux"],
    });
    expect(fixPlan("install-codex", os("apt"))).toMatchObject({ kind: "run", command: "npm install -g @openai/codex" });
    expect(fixPlan("gh-setup-git", null)).toMatchObject({ kind: "run", command: "gh auth setup-git" });
  });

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

  it("runs Google's own installer for Antigravity's agy, under pipefail, but never on Windows", () => {
    const script = "curl -fsSL https://antigravity.google/cli/install.sh | bash";
    for (const machine of [os("apt"), os("brew", "macos"), os(null), null]) {
      expect(fixPlan("install-antigravity", machine)).toEqual({
        kind: "run",
        command: script,
        argv: ["bash", "-o", "pipefail", "-c", script],
      });
    }
    expect(fixPlan("install-antigravity", os(null, "windows"))).toEqual({
      kind: "yours",
      command: null,
      reason: "windows",
    });
    expect(fixTitle("install-antigravity")).toBe("Install Antigravity");
    expect(fixVerifyCommand("install-antigravity")).toBe("command -v agy");
  });

  it("knows no fix outside its list", () => {
    expect(MachineFixId.safeParse("rm -rf ~").success).toBe(false);
    expect(MachineFixId.safeParse("install-curl").success).toBe(false);
  });

  it("names each fix and how to check it", () => {
    expect(fixTitle("install-claude-code")).toBe("Install Claude Code");
    expect(fixVerifyCommand("install-claude-code")).toBe("command -v claude");
    expect(fixVerifyCommand("gh-setup-git")).toContain("credential.https://github.com.helper");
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
  it("names a fix on the rows the board can do something for, and none on logins in a browser", () => {
    const m = engine({ logins: [{ name: "codex", state: "logged-out", detail: null }, ...engine().logins!] });
    expect(row(m, "tmux").fixId).toBe("install-tmux");
    expect(row(m, "cli:codex").fixId).toBe("install-codex");
    expect(row(m, "login:git").fixId).toBe("gh-setup-git");
    expect(row(m, "login:codex").fixId).toBeNull();
  });

  it("offers Fix for an allow-listed command, and the agent only where Fix can't do it", () => {
    const m = engine();
    expect(fixOffer(m, row(m, "cli:codex"))).toEqual({
      command: "npm install -g @openai/codex",
      agent: false,
      agentOff: null,
    });
    // tmux needs sudo on Ubuntu: no Fix, but the agent may try without it.
    expect(fixOffer(m, row(m, "tmux"))).toEqual({ command: null, agent: true, agentOff: null });
    // Once Fix has failed, the agent is offered too.
    expect(fixOffer(m, row(m, "cli:codex"), true)).toMatchObject({
      command: "npm install -g @openai/codex",
      agent: true,
    });
  });

  it("offers Fix for a missing agy with Google's installer", () => {
    const m = engine({ readiness: [item("tmux", "ok"), item("cli:antigravity", "missing")] });
    const agy = machineReadiness(m, ["antigravity"])
      .groups.flatMap((g) => g.rows)
      .find((r) => r.id === "cli:antigravity");
    expect(agy).toMatchObject({ name: "agy", fixId: "install-antigravity" });
    expect(fixOffer(m, agy!)).toEqual({
      command: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      agent: false,
      agentOff: null,
    });
  });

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

  it("offers the agent only with Claude Code logged in there", () => {
    const m = engine({ logins: [{ name: "claude", state: "logged-out", detail: null }] });
    expect(fixOffer(m, row(m, "tmux"))).toMatchObject({
      agent: false,
      agentOff: "Claude Code isn't logged in on engine",
    });
  });

  it("offers nothing on a runner that can't fix, one not connected, or gh's git setup before gh is logged in", () => {
    const old = engine({ fixes: null });
    expect(fixOffer(old, row(old, "cli:codex"))).toEqual({ command: null, agent: false, agentOff: null });
    const away = engine({ connection: "unreachable" });
    expect(fixOffer(away, row(away, "cli:codex")).command).toBeNull();
    const noGh = engine({
      logins: [
        { name: "claude", state: "ok", detail: null },
        { name: "gh", state: "logged-out", detail: null },
        { name: "git", state: "logged-out", detail: null },
      ],
    });
    expect(fixOffer(noGh, row(noGh, "login:git"))).toEqual({ command: null, agent: false, agentOff: null });
  });

  it("offers Repair for broken T3 Code links on any OS, never the agent, and makes the T3 group partial", () => {
    const links = (state: MachineReadinessItem["state"]) => ({
      ...item("t3:antigravity-links", state),
      group: "t3" as const,
    });
    const m = engine({
      os: { id: "windows", name: "Windows", packageManager: null },
      t3: { state: "connected", detail: null },
      readiness: [links("failing")],
    });
    const view = machineReadiness(m, ["t3-code"]);
    const t3 = view.groups.find((g) => g.id === "t3")!;
    expect(t3.state).toBe("partial");
    const broken = t3.rows.find((r) => r.id === "t3:antigravity-links")!;
    expect(broken).toMatchObject({ state: "failing", fixId: "repair-t3-antigravity-links" });
    expect(fixOffer(m, broken)).toEqual({ command: null, agent: false, agentOff: null, repair: true });
    expect(fixPlan("repair-t3-antigravity-links", null)).toMatchObject({ kind: "repair", command: null });

    const fixed = engine({ t3: { state: "connected", detail: null }, readiness: [links("ok")] });
    const group = machineReadiness(fixed, ["t3-code"]).groups.find((g) => g.id === "t3")!;
    expect(group.state).toBe("ready");
    expect(group.rows.find((r) => r.id === "t3:antigravity-links")?.fixId).toBeNull();
    // No profile there: no row.
    const none = engine({ t3: { state: "connected", detail: null }, readiness: [] });
    expect(machineReadiness(none, ["t3-code"]).groups.find((g) => g.id === "t3")!.rows).toHaveLength(1);
  });
});
