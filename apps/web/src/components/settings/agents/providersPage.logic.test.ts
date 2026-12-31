import type {
  Machine,
  MachineBoardAccess,
  MachineProviders,
  MachineSkillSync,
  ProviderBoardAccess,
  ProviderCliStatus,
  ProviderId,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  accessLine,
  boardSkills,
  firstProvider,
  headingLine,
  listLine,
  offLine,
  skillsLine,
  standing,
  standingRow,
  summary,
} from "./providersPage.logic";

const AT = "2026-12-24T08:00:00.000Z";
const FOUND: ProviderCliStatus = { found: true, path: "/bin/x", version: "2.1.30 (Claude Code)", error: null };
const MISSING: ProviderCliStatus = { found: false, path: null, version: null, error: "x isn't on PATH" };

const machine = (over: Partial<Machine> = {}): Machine =>
  ({
    id: "m1",
    instanceId: "i1",
    name: "Laptop",
    connection: "connected",
    logins: [
      { name: "claude", state: "ok", detail: null },
      { name: "codex", state: "logged-out", detail: null },
    ],
    t3: { state: "connected", detail: null },
    clonesProjects: false,
    runsInFlight: 0,
    agentsAtWork: 0,
    versionState: "same",
    ...over,
  }) as Machine;

const report = (cli: ProviderCliStatus, over: Partial<MachineProviders> = {}): MachineProviders => ({
  machine: { id: "m1", instanceId: "i1", name: "Laptop" },
  state: "live",
  error: null,
  lastSeenAt: null,
  cliPaths: {},
  report: {
    providers: {
      ok: true,
      value: {
        mcpUrl: "http://127.0.0.1:4318/mcp",
        checkedAt: AT,
        providers: (["claude-code", "codex", "antigravity"] as const).map((id) => ({
          id,
          cli,
          mcp: null,
          t3: null,
          models: null,
        })),
      },
      readAt: AT,
    },
  },
  ...over,
});

const access = (state: ProviderBoardAccess["state"], over: Partial<ProviderBoardAccess> = {}): MachineBoardAccess => ({
  machineId: "m1",
  machineName: "Laptop",
  needsUpdate: false,
  threadsBlocked: null,
  providers: (["claude-code", "codex", "antigravity"] as const).map((provider) => ({
    provider,
    state,
    name: state === "connected" ? "cortex" : null,
    error: null,
    command: "x mcp add",
    nameUnchecked: false,
    attention: state === "not-connected" || state === "failed" ? (["board"] as const) : [],
    quiet: [],
    ...over,
  })),
});

const at = (
  id: ProviderId,
  over: { machine?: Partial<Machine>; cli?: ProviderCliStatus; report?: Partial<MachineProviders> } = {},
) => standing(id, machine(over.machine), report(over.cli ?? FOUND, over.report), access("connected"));

describe("how a provider stands on a machine", () => {
  it("is signed in, installed where nothing says whether it is, or signed out with the command for it", () => {
    expect(at("claude-code")).toMatchObject({ tone: "success", line: "Signed in", version: "v2.1.30", ready: true });
    expect(at("antigravity")).toMatchObject({ tone: "success", line: "Installed", ready: true, signIn: null });
    expect(at("codex")).toMatchObject({
      tone: "warning",
      line: "Not signed in",
      version: "v2.1.30",
      ready: false,
      signIn: "codex login",
    });
  });

  it("tells a CLI the machine doesn't have from one that doesn't work", () => {
    expect(at("claude-code", { cli: MISSING })).toMatchObject({ tone: "muted", line: "Not installed", note: null });
    expect(at("claude-code", { cli: MISSING, report: { cliPaths: { "claude-code": "/opt/claude" } } })).toMatchObject({
      tone: "warning",
      line: "Not found there",
      cliPath: "/opt/claude",
    });
    const broken = { ...MISSING, path: "/bin/claude", error: "it exited with code 1" };
    expect(at("claude-code", { cli: broken })).toMatchObject({
      tone: "warning",
      line: "Not working",
      note: "it exited with code 1.",
    });
  });

  it("goes by the machine when it is away, keeping the version it last said, and can't be changed from here", () => {
    const offline = at("claude-code", { machine: { connection: "unreachable" } });
    expect(offline).toMatchObject({ line: "Offline", version: "v2.1.30", ready: false });
    expect(offline.blocked).toBe("Laptop isn't connected");
    const old = at("claude-code", { machine: { connection: "needs-update" } });
    expect(old).toMatchObject({ tone: "warning", line: "Needs an update" });
    expect(old.blocked).toBe("Laptop needs an update first");
  });

  it("is being checked until the machine has said, and says so when it didn't answer or couldn't look", () => {
    expect(standing("codex", machine(), undefined, undefined)).toMatchObject({ line: "Checking…", access: null });
    expect(at("codex", { report: { state: "unanswered", report: {} } }).line).toBe("Didn't answer");
    const failed = at("codex", { report: { report: { providers: { ok: false, error: "no shell", readAt: AT } } } });
    expect(failed).toMatchObject({ line: "Couldn't check", note: "no shell." });
  });

  it("reads T3 Code from the machine's own connection to it", () => {
    expect(at("t3-code")).toMatchObject({ tone: "success", line: "Connected", ready: true, note: null });
    expect(at("t3-code", { machine: { t3: { state: "not-running", detail: null } } })).toMatchObject({
      line: "Not running",
      ready: false,
      blocked: null,
    });
    expect(at("t3-code", { machine: { t3: { state: "error", detail: "The token expired" } } })).toMatchObject({
      tone: "danger",
      note: "The token expired.",
    });
    // A machine that hasn't said takes no pairing link yet.
    expect(at("t3-code", { machine: { t3: null, runsInFlight: null } }).blocked).toBe("Read once the machine answers.");
  });
});

describe("a provider's line in the list", () => {
  const good = at("claude-code");
  const out = at("codex");

  it("is the version on the only machine, or what is wrong there", () => {
    expect(summary([good])).toEqual({ tone: "success", text: "v2.1.30" });
    expect(summary([out])).toEqual({ tone: "warning", text: "Not signed in" });
    expect(summary([])).toEqual({ tone: "muted", text: "No machine yet" });
  });

  it("counts the machines it is ready on when there are several", () => {
    expect(summary([good, good])).toEqual({ tone: "success", text: "Ready on 2 of 2 machines" });
    expect(summary([good, out])).toEqual({ tone: "warning", text: "Ready on 1 of 2 machines" });
    expect(summary([out, out]).tone).toBe("muted");
    const unread = standing("codex", machine(), undefined, undefined);
    expect(summary([unread, unread])).toEqual({ tone: "muted", text: "Checking…" });
  });

  it("says first that its sessions can't reach the board, where it is ready", () => {
    const lacking = standing("claude-code", machine(), report(FOUND), access("not-connected"));
    expect(listLine([lacking])).toEqual({ tone: "warning", text: "Not connected to the board" });
    expect(listLine([good, lacking]).text).toBe("No board access on 1 of 2");
    expect(listLine([standing("claude-code", machine(), report(FOUND), access("connecting"))]).text).toBe("v2.1.30");
    expect(listLine([good]).text).toBe("v2.1.30");
    // Its heading has the room to say it in full, and says what is wrong as the list does.
    expect(headingLine([good])).toEqual({ tone: "success", text: good.line });
    expect(headingLine([lacking])).toEqual(listLine([lacking]));
    expect(headingLine([good, good])).toEqual(listLine([good, good]));
    // Lacking board access is something to put right, though the CLI itself is fine.
    expect([standingRow(good, null).attention, standingRow(lacking, null).attention]).toEqual([false, true]);
  });

  it("warns of what the server says needs the user, and of nothing else", () => {
    const codexThat = (over: Partial<ProviderBoardAccess>, on: Partial<Machine> = {}) =>
      standing("codex", machine(on), report(FOUND), access("absent", over));
    // Signed out and online, which lights the dot, or the same on a machine that is away.
    expect(listLine([codexThat({ attention: ["login"] }), good])).toEqual({
      tone: "warning",
      text: "Ready on 1 of 2 machines",
    });
    expect(listLine([codexThat({}, { connection: "unreachable" }), good]).tone).toBe("muted");
    // Silenced: it still says what is wrong, without the warning.
    const quiet = standing("claude-code", machine(), report(FOUND), access("not-connected", { quiet: ["board"] }));
    expect(listLine([quiet, good])).toEqual({ tone: "muted", text: "No board access on 1 of 2" });
    expect(standingRow(quiet, null).attention).toBe(false);
    // Signed out and silenced: that the board is missing as well still shows, and each has its say once both are.
    const both = (quietOf: ProviderBoardAccess["quiet"]) =>
      codexThat({ attention: ["login", "board"], quiet: quietOf });
    expect(listLine([both(["login"]), good])).toEqual({ tone: "warning", text: "No board access on 1 of 2" });
    expect(listLine([both([]), good]).text).toBe("Ready on 1 of 2 machines");
    expect(
      [both([]), both(["login"]), both(["board"]), both(["login", "board"])].map((s) => standingRow(s, null).attention),
    ).toEqual([true, true, true, false]);
    // T3 Code has no board access of its own to go by.
    expect(listLine([at("t3-code", { machine: { t3: { state: "error", detail: null } } })]).tone).toBe("danger");
  });

  it("needs attention for its skills, on a machine where all else is right", () => {
    const skills = (sync: object) => boardSkills("claude-code", good, sync as MachineSkillSync);
    const synced = (differs: string[]) => ({
      state: "synced",
      harnesses: [{ harness: "claude", installed: ["a"], differs }],
    });
    expect(standingRow(good, skills(synced([]))).attention).toBe(false);
    expect(standingRow(good, skills(synced(["b"]))).attention).toBe(true);
    expect(standingRow(good, skills({ state: "failed", harnesses: [] })).attention).toBe(true);
    // Without the CLI, Board access has no row for it.
    const absent = standing("claude-code", machine(), report(MISSING), access("absent"));
    expect(boardSkills("claude-code", absent, { state: "failed" } as MachineSkillSync)).toBeNull();
  });

  it("is Off for one that is switched off, unless no machine has it", () => {
    const none = at("claude-code", { cli: MISSING });
    expect(offLine([good, none])).toBe("Off");
    expect(offLine([none, none])).toBe("Not installed");
    expect(offLine([])).toBe("Off");
  });
});

describe("board access", () => {
  it("names each state", () => {
    expect(accessLine({ state: "connected" }).tone).toBe("success");
    expect(accessLine({ state: "failed" })).toEqual({ tone: "danger", text: "Couldn't connect" });
    expect(accessLine({ state: "not-connected" }).text).toBe("Not connected");
  });

  it("counts the skills there, with the ones changed by hand", () => {
    const sync = (installed: string[], differs: string[]) =>
      ({
        state: "synced",
        harnesses: [{ harness: "claude", path: "~/.claude/skills", installed, differs, removed: [], kept: [] }],
      }) as unknown as MachineSkillSync;
    expect(skillsLine("claude-code", sync(["a", "b"], []))).toEqual({ tone: "success", text: "2 skills, up to date" });
    expect(skillsLine("claude-code", sync(["a"], ["b"]))).toEqual({
      tone: "warning",
      text: "2 skills, 1 changed there",
    });
    expect(skillsLine("codex", sync(["a"], [])).text).toBe("No skills yet");
    expect(skillsLine("codex", undefined).text).toBe("No skills yet");
  });
});

describe("the provider shown at first", () => {
  it("is the one a link names, else the first switched on, else the first offered", () => {
    const on = [{ id: "codex" as const, enabled: true }];
    expect(firstProvider("antigravity", on)).toBe("antigravity");
    expect(firstProvider("copilot-cli", on)).toBe("codex");
    expect(firstProvider(null, on)).toBe("codex");
    expect(firstProvider(null, [])).toBe("t3-code");
  });
});
