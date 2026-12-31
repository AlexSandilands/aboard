import { describe, expect, it } from "vitest";
import {
  cliSessionAvailability,
  cliSessionsBlocked,
  type AutomationInUse,
  configuredProviders,
  machineReadiness,
  type ProvidersInUseSettings,
} from "./machineReadiness.ts";
import { installFix } from "./machineFixes.ts";
import { T3_NOT_ANSWERING, t3OddAnswer, type Machine, type MachineReadinessItem } from "./fleet.ts";
import type { ModelTiers } from "../providers/modelTiers.ts";
import type { ProviderSetting } from "../providers/providers.ts";

const item = (id: string, state: MachineReadinessItem["state"]): MachineReadinessItem => ({
  id,
  group: "cli",
  state,
  detail: null,
  fix: null,
});

type ReadyMachine = Parameters<typeof machineReadiness>[0];
const engine = (over: Partial<Machine> = {}): ReadyMachine => ({
  name: "engine",
  version: "1.4.2",
  connection: "connected",
  logins: [
    { name: "claude", state: "ok", detail: null },
    { name: "codex", state: "ok", detail: null },
    { name: "gh", state: "ok", detail: null },
    { name: "git", state: "ok", detail: null },
  ],
  pushes: null,
  t3: { state: "connected", detail: null },
  os: { id: "arch", name: "Arch Linux", packageManager: "pacman" },
  readiness: [item("tmux", "ok"), item("cli:claude-code", "ok"), item("cli:codex", "ok")],
  ...over,
});

const group = (m: ReadyMachine, id: string, inUse = ["claude-code", "codex", "t3-code"] as const) =>
  machineReadiness(m, [...inUse]).groups.find((g) => g.id === id);

describe("a fix command", () => {
  it("is the machine's own package manager's", () => {
    const on = (packageManager: "pacman" | "apt" | "brew" | "dnf" | "zypper" | "apk") =>
      installFix("tmux", { id: null, name: null, packageManager })?.command;
    expect(on("pacman")).toBe("sudo pacman -S tmux");
    expect(on("apt")).toBe("sudo apt install tmux");
    expect(on("brew")).toBe("brew install tmux");
    expect(on("dnf")).toBe("sudo dnf install tmux");
    expect(on("zypper")).toBe("sudo zypper install tmux");
    expect(on("apk")).toBe("sudo apk add tmux");
  });

  it("uses each manager's name for the package", () => {
    expect(installFix("gh", { id: "arch", name: null, packageManager: "pacman" })?.command).toBe(
      "sudo pacman -S github-cli",
    );
    expect(installFix("gh", { id: "ubuntu", name: null, packageManager: "apt" })?.command).toBe("sudo apt install gh");
  });

  it("is Google's own installer for agy, outside Windows", () => {
    expect(installFix("antigravity", { id: "ubuntu", name: null, packageManager: "apt" })).toEqual({
      command: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      where: "machine",
    });
    expect(installFix("antigravity", { id: "windows", name: "Windows", packageManager: null })).toBeNull();
  });

  it("is npm's for a CLI anywhere, and none for a package when the manager isn't known", () => {
    expect(installFix("codex", null)).toEqual({ command: "npm install -g @openai/codex", where: "machine" });
    expect(installFix("tmux", null)).toBeNull();
    expect(installFix("tmux", { id: "plan9", name: null, packageManager: null })).toBeNull();
  });
});

describe("what a machine is ready for", () => {
  it("is ready for everything when every check passes", () => {
    const view = machineReadiness(engine(), ["claude-code", "codex", "t3-code"]);
    expect(view.groups.map((g) => [g.id, g.state])).toEqual([
      ["headless", "ready"],
      ["t3", "ready"],
      ["cli", "ready"],
    ]);
  });

  it("tells a T3 Code that doesn't answer from one that isn't running", () => {
    const t3 = (detail: string | null) => group(engine({ t3: { state: "not-running", detail } }), "t3");
    expect(t3(null)?.missing).toMatchObject([{ state: "missing", words: "Not running" }]);
    expect(t3(T3_NOT_ANSWERING)?.missing).toMatchObject([{ state: "failing", words: "Not answering" }]);
    expect(t3(t3OddAnswer("HTTP 500"))?.missing).toMatchObject([{ state: "failing", words: "Unexpected answer" }]);
  });

  it("turns off CLI sessions only when tmux is missing, with the command to install it", () => {
    const m = engine({
      readiness: [
        { ...item("tmux", "missing"), fix: { command: "sudo pacman -S tmux", where: "machine" } },
        item("cli:claude-code", "ok"),
      ],
    });
    expect(group(m, "headless")?.state).toBe("ready");
    expect(group(m, "t3")?.state).toBe("ready");
    expect(group(m, "cli")).toMatchObject({
      state: "unavailable",
      missing: [{ name: "tmux", fix: { command: "sudo pacman -S tmux" } }],
    });
    for (const harness of ["claude-code", "codex"] as const) {
      expect(cliSessionAvailability(m, harness)).toEqual({
        state: "unavailable",
        reason: "tmux isn't installed on engine",
      });
    }
  });

  it("turns off only the CLI that is missing", () => {
    const m = engine({ readiness: [item("tmux", "ok"), item("cli:claude-code", "ok"), item("cli:codex", "missing")] });
    expect(group(m, "cli")?.state).toBe("partial");
    expect(cliSessionAvailability(m, "codex")).toEqual({
      state: "unavailable",
      reason: "codex isn't installed on engine",
    });
    expect(cliSessionAvailability(m, "claude-code").state).toBe("available");
  });

  it("turns sessions off on Windows, where there is no tmux", () => {
    expect(cliSessionAvailability(engine({ platform: "win32" }), "claude-code")).toEqual({
      state: "unavailable",
      reason: "tmux, which a session runs in, isn't on engine (Windows)",
    });
    const noTmux = engine({ readiness: [item("tmux", "missing")] });
    expect(cliSessionsBlocked(noTmux)).toBe("tmux isn't installed on engine");
  });

  it("never turns anything off for a runner that can't tell, or a machine that isn't connected", () => {
    const older = engine({ readiness: null, t3: null });
    expect(group(older, "cli")?.state).toBe("unknown");
    expect(group(older, "cli")?.rows.find((r) => r.id === "tmux")?.detail).toBe(
      "engine's runner (1.4.2) doesn't report this. Update it to check.",
    );
    expect(cliSessionAvailability(older, "claude-code").state).toBe("unknown");
    const away = engine({ connection: "unreachable", readiness: [item("tmux", "missing")] });
    expect(cliSessionAvailability(away, "claude-code").state).toBe("unknown");
    expect(cliSessionsBlocked(away)).toBeNull();
  });

  it("lists only the providers in use, and says which are left out", () => {
    const view = machineReadiness(engine(), ["claude-code"], ["claude-code", "codex", "copilot-cli"]);
    expect(view.groups.map((g) => g.id)).toEqual(["headless", "cli"]);
    expect(view.groups[0]!.rows.map((r) => r.name)).toEqual(["claude", "gh", "git push"]);
    expect(view.groups[1]!.rows.map((r) => r.name)).toEqual(["tmux", "claude"]);
    expect(view.notChecked).toEqual(["codex", "copilot-cli"]);
  });

  it("puts a failing push and its command under headless runs, which still run", () => {
    const m = engine({
      pushes: [
        {
          projectId: "p1",
          title: "aboard",
          transport: "https",
          host: "github.com",
          state: "failing",
          detail: "No credentials.",
          command: "gh auth setup-git",
        },
      ],
    });
    expect(group(m, "headless")).toMatchObject({
      state: "partial",
      missing: [{ name: "git push · aboard (https)", fix: { command: "gh auth setup-git", where: "machine" } }],
    });
  });

  it("can't run headless at all when no provider in use is logged in", () => {
    const m = engine({
      logins: [
        { name: "claude", state: "logged-out", detail: null },
        { name: "gh", state: "ok", detail: null },
      ],
    });
    expect(machineReadiness(m, ["claude-code"]).groups[0]).toMatchObject({
      state: "unavailable",
      missing: [{ name: "claude", fix: { command: "claude", where: "machine" } }],
    });
  });
});

// ── Which providers are in use ───────────────────────────────────────────

const on = (...ids: ProviderSetting["id"][]): ProviderSetting[] => ids.map((id) => ({ id, enabled: true }));
const tiers: ModelTiers = {
  light: { description: null, t3: null, cli: {} },
  standard: { description: null, t3: null, cli: {} },
  deep: { description: null, t3: null, cli: {} },
};
const settings = (over: Partial<ProvidersInUseSettings> = {}): ProvidersInUseSettings => ({
  providers: on("claude-code", "codex"),
  handoffMenus: { "t3-code": true, "claude-code": true, codex: true, "copilot-cli": true, antigravity: true },
  customHandoffs: [],
  operationModels: {},
  modelTiers: tiers,
  modelProfiles: [],
  headlessReviewEnabled: false,
  ...over,
});

describe("the providers a machine checks", () => {
  it("leave out one that isn't added, whatever the menus show", () => {
    expect(configuredProviders(settings(), [])).toEqual(["claude-code", "codex"]);
  });

  it("leave out a hidden hand-off target nothing else uses", () => {
    const hidden = settings({
      handoffMenus: { "t3-code": true, "claude-code": true, codex: false, "copilot-cli": true, antigravity: true },
    });
    expect(configuredProviders(hidden, [])).toEqual(["claude-code"]);
  });

  it("count a provider only a custom automation runs on", () => {
    const hidden = settings({
      handoffMenus: { "t3-code": true, "claude-code": true, codex: false, "copilot-cli": true, antigravity: true },
    });
    const automation = {
      operation: "customTask" as const,
      choice: { provider: "codex" as const, model: "gpt-5.5" },
      runner: "headless" as const,
    };
    expect(configuredProviders(hidden, [automation])).toEqual(["claude-code", "codex"]);
  });

  it("count every tier's preferred provider for task work on an inherited model", () => {
    const menusOff = { "t3-code": false, "claude-code": false, codex: false, "copilot-cli": false, antigravity: false };
    const deepCodex = { ...tiers, deep: { ...tiers.deep, provider: "codex" as const } };
    const run = { operation: "taskRun" as const, choice: null, runner: "headless" as const };
    expect(configuredProviders(settings({ handoffMenus: menusOff, modelTiers: deepCodex }), [run])).toEqual([
      "claude-code",
      "codex",
    ]);
    // Without that tier, the first provider added runs every task.
    expect(configuredProviders(settings({ handoffMenus: menusOff }), [run])).toEqual(["claude-code"]);
  });

  it("count T3 Code for a hand-off to it, or an automation that may start a thread", () => {
    const menusOff = { "t3-code": false, "claude-code": true, codex: true, "copilot-cli": true, antigravity: true };
    const t3 = settings({ providers: on("t3-code", "claude-code"), handoffMenus: menusOff });
    const run = (runner: "auto" | "headless" | "t3") => ({ operation: "taskRun" as const, choice: null, runner });
    expect(configuredProviders(t3, [run("headless")])).toEqual(["claude-code"]);
    expect(configuredProviders(t3, [run("auto")])).toEqual(["t3-code", "claude-code"]);
    // T3 Code only starts no CLI, except on a model picked for one.
    const noMenus = { ...t3, handoffMenus: { ...menusOff, "claude-code": false } };
    expect(configuredProviders(noMenus, [run("t3")])).toEqual(["t3-code"]);
    const typed = { ...run("t3"), choice: { provider: "claude-code" as const, model: "opus" } };
    expect(configuredProviders(noMenus, [typed])).toEqual(["t3-code", "claude-code"]);
    // A custom automation's own model counts when the custom model set over it was deleted, not when a tier is.
    const over = (choice: AutomationInUse["choice"]) => ({ ...run("t3"), choice, actionModel: typed.choice });
    expect(configuredProviders(noMenus, [over({ profile: "deleted" })])).toEqual(["t3-code", "claude-code"]);
    expect(configuredProviders(noMenus, [over({ tier: "deep" })])).toEqual(["t3-code"]);
    expect(configuredProviders({ ...t3, handoffMenus: { ...menusOff, "t3-code": true } }, [])).toEqual([
      "t3-code",
      "claude-code",
    ]);
  });

  it("count every provider that has the MCP servers an automation names on some machine, unless its model says", () => {
    const menusOff = { "t3-code": false, "claude-code": false, codex: false, "copilot-cli": false, antigravity: false };
    const none = settings({ handoffMenus: menusOff });
    const run = (codex: string[], choice: AutomationInUse["choice"] = null): AutomationInUse => ({
      operation: "customDetached",
      choice,
      needs: ["userMcp"],
      mcp: { userMcp: { servers: ["jira"], lists: { "claude-code": ["jira"], codex } } },
      runner: "headless",
    });
    expect(configuredProviders(none, [run(["jira"])])).toEqual(["claude-code", "codex"]);
    expect(configuredProviders(none, [run([])])).toEqual(["claude-code"]);
    expect(configuredProviders(none, [run(["jira"], { provider: "claude-code", model: "opus" })])).toEqual([
      "claude-code",
    ]);
  });

  it("leave out one switched off", () => {
    const off = settings({ providers: [...on("claude-code"), { id: "codex", enabled: false }] });
    expect(configuredProviders(off, [])).toEqual(["claude-code"]);
  });
});
