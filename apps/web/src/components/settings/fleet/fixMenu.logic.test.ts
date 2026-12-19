import {
  machineReadiness,
  type Machine,
  type MachineFixProgress,
  type MachineReadinessItem,
  type ReadinessRow,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fixFor, fixMenu, fixStatus, needsYou } from "./fixMenu.logic";

const item = (id: string, state: MachineReadinessItem["state"]): MachineReadinessItem => ({
  id,
  group: "cli",
  state,
  detail: null,
  fix: null,
});

type MenuMachine = Parameters<typeof fixMenu>[0] & Parameters<typeof machineReadiness>[0];
const engine = (over: Partial<Machine> = {}): MenuMachine => ({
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
  fixes: { sudo: "asks" },
  ...over,
});

const rowOf = (m: MenuMachine, id: string): ReadinessRow =>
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

describe("a check's Fix menu", () => {
  it("leads with Fix where the board can run the command, and says what it runs", () => {
    const m = engine();
    const view = fixMenu(m, rowOf(m, "cli:codex"), []);
    expect(view?.primary).toMatchObject({ choice: "command", label: "Fix" });
    expect(view?.items.map((i) => [i.choice, i.disabled, i.hint])).toEqual([
      ["command", false, "Runs npm install -g @openai/codex on engine"],
      ["agent", true, "Fix can do this one"],
      ["copy", false, "npm install -g @openai/codex"],
    ]);
  });

  it("leads with Fix with agent where the command needs sudo", () => {
    const m = engine();
    const view = fixMenu(m, rowOf(m, "tmux"), []);
    expect(view?.primary).toMatchObject({ choice: "agent" });
    expect(view?.items[0]).toMatchObject({ disabled: true, hint: "Needs sudo: run it yourself" });
  });

  it("offers only Copy where sudo works without a password, with the reason in the menu", () => {
    const m = engine({ fixes: { sudo: "passwordless" } });
    const view = fixMenu(m, rowOf(m, "tmux"), []);
    expect(view?.primary).toMatchObject({ choice: "copy", label: "Copy command" });
    expect(view?.items[1]).toMatchObject({
      disabled: true,
      hint: "engine can become root without a password, so an agent there could run anything as root",
    });
  });

  it("leads with the agent once Fix has failed", () => {
    const m = engine();
    const view = fixMenu(m, rowOf(m, "cli:codex"), [
      progress({ state: "failed", error: "It exited 243", commandFailed: true }),
    ]);
    expect(view?.primary).toMatchObject({ choice: "agent" });
    expect(view?.items[0]?.disabled).toBe(false);
  });

  it("still offers the agent after it failed too, since the Fix before it did", () => {
    const m = engine();
    const view = fixMenu(m, rowOf(m, "cli:codex"), [progress({ mode: "agent", state: "failed", commandFailed: true })]);
    expect(view?.primary).toMatchObject({ choice: "agent" });
  });

  it("is left out where the machine can't fix anything, or the row is a login in a browser", () => {
    const old = engine({ fixes: null });
    expect(fixMenu(old, rowOf(old, "cli:codex"), [])).toBeNull();
    const m = engine();
    expect(fixMenu(m, rowOf(m, "login:gh"), [])).toBeNull();
  });
});

describe("how a fix reads on its row", () => {
  it("says it is running, and how it ended", () => {
    expect(fixStatus(progress({}))).toEqual({ tone: "running", text: "Fixing…" });
    expect(fixStatus(progress({ mode: "agent" })).text).toBe("Claude Code is working on it…");
    expect(fixStatus(progress({ state: "done", verified: true }))).toEqual({ tone: "done", text: "Fixed" });
    expect(fixStatus(progress({ state: "failed", error: "It exited 243" })).text).toBe("Fix failed: it exited 243");
  });

  it("keeps a fixed row under Needs you until its result is dismissed", () => {
    const m = engine({ readiness: [item("tmux", "missing"), item("cli:codex", "ok")] });
    const view = machineReadiness(m, ["codex"]);
    expect(needsYou(view, []).map((r) => r.id)).not.toContain("cli:codex");
    expect(needsYou(view, [progress({ state: "done", verified: true })]).map((r) => r.id)).toContain("cli:codex");
  });

  it("doesn't show a CLI's install on its login, which still needs the user", () => {
    const m = engine({ logins: [{ name: "codex", state: "logged-out", detail: null }] });
    const login = rowOf(m, "login:codex");
    expect(fixFor(login, [progress({ state: "running" })])).toBeNull();
    expect(fixFor(rowOf(m, "cli:codex"), [progress({ state: "running" })])?.fix).toBe("install-codex");
  });
});

describe("the T3 link repair's menu", () => {
  const broken = (state: MachineReadinessItem["state"]) =>
    engine({
      t3: { state: "connected", detail: null },
      readiness: [{ ...item("t3:antigravity-links", state), group: "t3" }],
    });
  const linksRow = (m: MenuMachine) =>
    machineReadiness(m, ["t3-code"])
      .groups.flatMap((g) => g.rows)
      .find((r) => r.id === "t3:antigravity-links")!;

  it("is one Repair button, with no agent and nothing to copy", () => {
    const m = broken("failing");
    const view = fixMenu(m, linksRow(m), []);
    expect(view?.primary).toMatchObject({ choice: "command", label: "Repair", disabled: false });
    expect(view?.items).toHaveLength(1);
  });

  it("keeps its result on the row once the links pass, worded as a repair", () => {
    const m = broken("ok");
    const done = progress({ fix: "repair-t3-antigravity-links", state: "done", verified: true });
    expect(fixMenu(m, linksRow(m), [done])).toBeNull();
    expect(fixFor(linksRow(m), [done])).toBe(done);
    expect(fixStatus(done)).toEqual({ tone: "done", text: "Repaired" });
    expect(fixStatus(progress({ fix: "repair-t3-antigravity-links" })).text).toBe("Repairing…");
  });
});
