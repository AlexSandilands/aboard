import { FLEET_PROVIDERS_PATH, MachineProvidersResponse } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { mergeModels } from "./machineProviders.ts";

// Cortex asks each connected machine what its agent CLIs are, the models they list and their plan limits, keeps the
// answers, and shows a machine that is offline as it last was (docs/features/plan-limits.md).

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** What makes a runner one with Claude Code installed at /opt/claude. */
const HAS_CLAUDE = {
  providerProbes: {
    resolve: (cmd: string) => (cmd === "claude" ? "/opt/claude" : null),
    version: () => Promise.resolve("2.1.0"),
    readFile: () => null,
  },
};

/** A runner with Claude Code installed, connected to a Cortex. */
async function pair() {
  const made = await createBoardAndRunner({ runner: HAS_CLAUDE });
  stops.push(made.stop);
  const { board, runner } = made;
  board.services.settings.update({ providers: [{ id: "claude-code", enabled: true }] });
  runner.services.settings.update({ providers: [{ id: "claude-code", enabled: true }] });
  const asked = () => made.net.sent.filter((r) => r.path === FLEET_PROVIDERS_PATH).length;
  return { ...made, asked };
}

/** The day before the pair's clock starts at. */
const yesterday = () => "2026-01-04T10:00:00.000Z";

describe("asking a machine for its agents", () => {
  it("reads what it has, keeps it, and says so to open pages", async () => {
    const { board, machine } = await pair();
    const answer = await board.integrations.remoteWork.providerReport(machine.id, {
      parts: ["providers"],
      refresh: false,
    });
    expect(answer.kind).toBe("answered");

    const { machines } = await board.integrations.machineProviders.read({ parts: ["providers"] });
    expect(MachineProvidersResponse.parse({ machines })).toBeTruthy();
    const [entry] = machines;
    expect(entry).toMatchObject({ machine: { id: machine.id, name: "engine" }, state: "live", error: null });
    const claude = entry!.report.providers?.ok
      ? entry!.report.providers.value.providers.find((p) => p.id === "claude-code")
      : undefined;
    expect(claude?.cli).toMatchObject({ found: true, path: "/opt/claude", version: "2.1.0" });
    expect(board.services.fleet.report(machine.id).providers).toMatchObject({ ok: true });
    expect(board.events).toContainEqual({ type: "machineProviders.changed", machineId: machine.id });
  });

  it("serves what it keeps while it is fresh, and asks again on Rescan", async () => {
    const { board, asked } = await pair();
    await board.integrations.machineProviders.read({ parts: ["providers"] });
    await board.integrations.machineProviders.read({ parts: ["providers"] });
    expect(asked()).toBe(1);
    await board.integrations.machineProviders.read({ parts: ["providers"], refresh: true });
    expect(asked()).toBe(2);
  });

  it("judges what it keeps by its own clock, not a machine's that runs behind", async () => {
    const { board, asked, clock } = await pair();
    const remote = board.integrations.remoteWork;
    const answer = remote.providerReport.bind(remote);
    // The machine stamps its reads ten minutes in the past.
    vi.spyOn(remote, "providerReport").mockImplementation(async (id, req) => {
      const got = await answer(id, req);
      if (got.kind !== "answered") return got;
      const behind = new Date(clock.now.getTime() - 10 * 60_000).toISOString();
      const report = Object.fromEntries(Object.entries(got.report).map(([p, r]) => [p, { ...r, readAt: behind }]));
      return { ...got, report };
    });
    await board.integrations.machineProviders.read({ parts: ["providers"] });
    await board.integrations.machineProviders.read({ parts: ["providers"] });
    expect(asked()).toBe(1);
  });

  it("sends a provider switched on since to the machine, and reads its limits again for it", async () => {
    const { board, runner, asked } = await pair();
    const limitsOf = async () => {
      const { machines } = await board.integrations.machineProviders.read({ parts: ["limits"] });
      const part = machines[0]!.report.limits;
      return part?.ok ? part.value.providers.map((p) => p.provider) : null;
    };
    expect(await limitsOf()).toEqual(["claude-code"]);
    board.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true },
        { id: "codex", enabled: true },
      ],
    });
    // Within the limits' five minutes, but they don't list Codex: the machine is sent the settings and asked again.
    expect(await limitsOf()).toEqual(["claude-code", "codex"]);
    expect(asked()).toBe(2);
    expect(runner.services.settings.get().providers.find((p) => p.id === "codex")?.enabled).toBe(true);
    await limitsOf();
    expect(asked()).toBe(2);
  });

  it("asks once for a provider switched on that the machine can't take, not at every read", async () => {
    const { board, asked } = await pair();
    const read = () => board.integrations.machineProviders.read({ parts: ["limits", "userMcp"] });
    await read();
    // The machine can't be sent the new settings, so its answers go on without Codex.
    vi.spyOn(board.integrations.remoteWork, "syncSettings").mockRejectedValue(new Error("the machine refused them"));
    board.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true },
        { id: "codex", enabled: true },
      ],
    });
    await read();
    expect(asked()).toBe(2);
    const { machines } = await read();
    expect(asked()).toBe(2);
    const limits = machines[0]!.report.limits;
    expect(limits?.ok ? limits.value.providers.map((p) => p.provider) : null).toEqual(["claude-code"]);
  });

  it("doesn't ask a machine that is offline, and shows what it said yesterday", async () => {
    const { board, machine, asked } = await pair();
    const readAt = yesterday();
    board.services.fleet.storeReport(machine.id, {
      limits: { ok: true, value: { providers: [], refreshAfter: null }, readAt },
    });
    board.services.disconnects.disconnected(machine.id);
    const answer = await board.integrations.remoteWork.providerReport(machine.id, { parts: ["limits"], refresh: true });
    expect(answer.kind).toBe("offline");
    const { machines } = await board.integrations.machineProviders.read({ parts: ["limits"], refresh: true });
    expect(machines[0]).toMatchObject({ state: "offline", report: { limits: { ok: true, readAt } } });
    expect(asked()).toBe(0);
  });

  it("says a machine that can't be reached didn't answer, and keeps what it said before", async () => {
    const { board, machine, net } = await pair();
    const readAt = yesterday();
    board.services.fleet.storeReport(machine.id, {
      limits: { ok: false, error: "claude timed out", readAt },
    });
    net.up = false;
    const { machines } = await board.integrations.machineProviders.read({ parts: ["limits"] });
    expect(machines[0]).toMatchObject({
      state: "unanswered",
      report: { limits: { ok: false, error: "claude timed out", readAt } },
    });
    expect(machines[0]!.error).toMatch(/^engine didn't answer/);
  });

  it("asks a machine that didn't answer again, rather than calling what it kept fresh", async () => {
    const { board, link, asked } = await pair();
    await board.integrations.machineProviders.read({ parts: ["providers"] });
    await link(false);
    const rescan = await board.integrations.machineProviders.read({ parts: ["providers"], refresh: true });
    expect(rescan.machines[0]!.state).toBe("unanswered");
    // What it kept is still fresh, but the page that refetches after the Rescan still hears it didn't answer.
    const again = await board.integrations.machineProviders.read({ parts: ["providers"] });
    expect(again.machines[0]!.state).toBe("unanswered");
    await link(true);
    const before = asked();
    const back = await board.integrations.machineProviders.read({ parts: ["providers"] });
    expect(back.machines[0]!.state).toBe("live");
    expect(asked()).toBe(before + 1);
    await board.integrations.machineProviders.read({ parts: ["providers"] });
    expect(asked()).toBe(before + 1);
  });

  it("says a machine too old to answer needs an update", async () => {
    const { board, machine, net } = await pair();
    net.rewrite = (path, res) => (path === FLEET_PROVIDERS_PATH ? new Response("Not found", { status: 404 }) : res);
    const { machines } = await board.integrations.machineProviders.read({ parts: ["providers"] });
    expect(machines[0]).toMatchObject({ state: "needsUpdate" });
    expect(machines[0]!.error).toContain("update it first");
    expect(board.services.fleet.report(machine.id)).toEqual({});
  });

  it("answers for every machine though one of them fails", async () => {
    const made = await pair();
    const other = await made.addRunner("forge");
    other.net.up = false;
    const { machines } = await made.board.integrations.machineProviders.read({ parts: ["providers"] });
    expect(machines.map((m) => [m.machine.name, m.state])).toEqual([
      ["engine", "live"],
      ["forge", "unanswered"],
    ]);
  });

  it("reads a machine that connects in the background, without its limits, and not again at every check", async () => {
    const { board, machine, asked } = await pair();
    board.integrations.machineProviders.connected(machine.id);
    board.integrations.machineProviders.connected(machine.id);
    await vi.waitFor(() =>
      expect(board.events).toContainEqual({ type: "machineProviders.changed", machineId: machine.id }),
    );
    expect(asked()).toBe(1);
    const report = board.services.fleet.report(machine.id);
    expect(Object.keys(report).sort()).toEqual(["models", "providers", "userMcp"]);
  });

  it("keeps a CLI path for one machine and sends it there, where its CLI is read again", async () => {
    const made = await pair();
    const { board, runner, machine } = made;
    const entry = await board.integrations.machineProviders.setCliPath(machine.id, "claude-code", "/usr/bin/claude");
    expect(entry.cliPaths).toEqual({ "claude-code": "/usr/bin/claude" });
    expect(runner.services.settings.get().providers).toEqual([
      { id: "claude-code", enabled: true, cliPath: "/usr/bin/claude" },
    ]);
    // Another machine keeps its own, and setting a path for one of its CLIs leaves its path for another as it was.
    const forge = await made.addRunner("forge");
    forge.app.services.settings.update({
      providers: [{ id: "claude-code", enabled: true, cliPath: "/home/forge/claude" }],
    });
    await board.integrations.machineProviders.setCliPath(forge.machine.id, "codex", "/srv/codex");
    expect(forge.app.services.settings.get().providers).toEqual([
      { id: "claude-code", enabled: true, cliPath: "/home/forge/claude" },
      // Codex isn't added, and its path still arrives, so the machine reads that CLI.
      { id: "codex", enabled: false, cliPath: "/srv/codex" },
    ]);
    expect(runner.services.settings.get().providers).toEqual([
      { id: "claude-code", enabled: true, cliPath: "/usr/bin/claude" },
    ]);
    // Clearing one from here clears it there too, and it is kept as cleared.
    await board.integrations.machineProviders.setCliPath(machine.id, "claude-code", null);
    expect(board.services.fleet.cliPaths(machine.id)).toEqual({ "claude-code": null });
    expect(runner.services.settings.get().providers[0]!.cliPath).toBeNull();
  });
});

describe("a machine that a new install took the place of", () => {
  it("is read and rescanned like any other, with its models and plan limits listed", async () => {
    const made = await pair();
    const { board, machine } = made;
    const reply = {
      type: "control_response",
      response: { subtype: "success", request_id: "models", response: { models: [{ value: "opus" }] } },
    };
    const fresh = await made.replaceMachine({
      integrations: {
        ...HAS_CLAUDE,
        agentModelProbes: {
          resolve: HAS_CLAUDE.providerProbes.resolve,
          version: HAS_CLAUDE.providerProbes.version,
          claudeInit: () => Promise.resolve(JSON.stringify(reply)),
          mtime: () => 1,
        },
      },
    });
    const asked = vi.spyOn(board.integrations.remoteWork, "providerReport");
    const providers = board.integrations.machineProviders;

    const { machines } = await providers.read({ parts: ["providers"] });
    expect(machines).toMatchObject([
      { machine: { id: machine.id, instanceId: fresh.machine.instanceId }, state: "live", error: null },
    ]);
    asked.mockClear();
    await providers.read({ parts: ["providers"], refresh: true });
    expect(asked).toHaveBeenCalledExactlyOnceWith(machine.id, { parts: ["providers"], refresh: true });

    const claude = (await providers.agentModels()).harnesses.find((h) => h.harness === "claude-code");
    expect(claude?.models.map((m) => m.value)).toEqual(["opus"]);
    expect((await providers.providerLimits()).providers.map((p) => p.provider)).toEqual(["claude-code"]);
  });

  it("is read as it connects, though the old install was read just before", async () => {
    const made = await pair();
    const { board, machine } = made;
    const read = () => Object.keys(board.services.fleet.report(machine.id)).sort();
    board.integrations.machineProviders.connected(machine.id);
    await vi.waitFor(() => expect(read()).toEqual(["models", "providers", "userMcp"]));
    await made.replaceMachine({ integrations: HAS_CLAUDE });
    // What the old install said no longer counts.
    expect(read()).toEqual([]);
    board.integrations.machineProviders.connected(machine.id);
    await vi.waitFor(() => expect(read()).toEqual(["models", "providers", "userMcp"]));
  });

  it("shows nothing kept of the old install, and what the new one says", async () => {
    const made = await pair();
    const { board, machine, clock } = made;
    const limits = (readAt: string) => ({
      limits: { ok: true as const, value: { providers: [], refreshAfter: null }, readAt },
    });
    // Stays stored, as on a server that replaced the machine before it left such reports out.
    board.services.fleet.storeReport(machine.id, limits(yesterday()));
    await made.replaceMachine();
    board.services.disconnects.disconnected(machine.id);
    const read = async () =>
      (await board.integrations.machineProviders.read({ parts: ["limits"] })).machines[0]!.report;
    expect(await read()).toEqual({});
    const readAt = clock.now.toISOString();
    board.services.fleet.storeReport(machine.id, limits(readAt));
    expect(await read()).toEqual(limits(readAt));
  });

  it("answers the settings Ask", async () => {
    const made = await pair();
    await made.replaceMachine();
    const answer = await made.board.integrations.machineProviders.askSettings({
      question: "where do I set the CLI path?",
      entries: [{ id: "agents.providers", title: "Providers", description: "", location: "Agents", keywords: [] }],
    });
    // Its own Ask ran: in a test its agent is one that always fails, and that answer came back.
    expect(answer).toEqual({ ok: false, error: "Claude Code is not available in tests" });
  });
});

describe("the models of several machines", () => {
  const status = (models: string[]) => ({
    harnesses: [
      {
        harness: "claude-code" as const,
        models: models.map((value) => ({ value, label: null, description: null, effortLevels: null })),
        cliVersion: "2.1.0",
        scannedAt: "2026-01-05T10:00:00.000Z",
        error: null,
      },
    ],
  });

  it("lists every model any of them has, marked with the machines that have it when not all do", () => {
    const [claude] = mergeModels([
      { machine: { id: "a", name: "engine" }, value: status(["sonnet", "opus"]) },
      { machine: { id: "b", name: "forge" }, value: status(["sonnet"]) },
    ]);
    expect(claude!.models).toEqual([
      expect.not.objectContaining({ value: "sonnet", machines: expect.anything() }),
      expect.objectContaining({ value: "opus", machines: ["engine"] }),
    ]);
  });
});

describe("the settings Ask on Cortex", () => {
  const question = {
    question: "where do I set the CLI path?",
    entries: [{ id: "agents.providers", title: "Providers", description: "", location: "Agents", keywords: [] }],
  };

  it("is answered by a connected machine's own Ask", async () => {
    const { board, machine, net } = await pair();
    const answer = await board.integrations.machineProviders.askSettings({ ...question, machineId: machine.id });
    // The machine's own Ask ran, as a job: in a test its agent is one that always fails, and that answer came back.
    expect(answer).toEqual({ ok: false, error: "Claude Code is not available in tests" });
    expect(net.sent.some((r) => r.path.endsWith("/fleet/jobs"))).toBe(true);
  });

  it("starts nothing on a machine that waits for Cortex to update itself, named or not", async () => {
    const { board, machine, net } = await pair();
    const held = vi.spyOn(board.services.fleet, "heldForUpdate").mockReturnValue(true);
    net.sent.length = 0;
    const ask = (input: Parameters<typeof board.integrations.machineProviders.askSettings>[0]) =>
      board.integrations.machineProviders.askSettings(input);
    const error = "engine starts nothing new until its server has restarted, which waits for the work there to end.";
    expect(await ask(question)).toEqual({ ok: false, error });
    expect(await ask({ ...question, machineId: machine.id })).toEqual({ ok: false, error });
    expect(net.sent).toEqual([]);
    held.mockReturnValue(false);
    expect(await ask(question)).toEqual({ ok: false, error: "Claude Code is not available in tests" });
  });

  it("goes to another machine than one that waits for Cortex to update itself", async () => {
    const { board, machine } = await pair();
    const other = board.services.fleet.add({
      instanceId: "forge-1",
      name: "forge",
      routes: [{ kind: "socket", deviceId: "d" }],
    });
    vi.spyOn(board.services.fleet, "heldForUpdate").mockImplementation((id) => id === machine.id);
    const answer = await board.integrations.machineProviders.askSettings(question);
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining(other.name) });
  });

  it("says so when no machine is connected", async () => {
    const { board, machine } = await pair();
    board.services.disconnects.disconnected(machine.id);
    expect(await board.integrations.machineProviders.askSettings(question)).toEqual({
      ok: false,
      error: "Ask runs on one of your machines, and none is connected.",
    });
    expect(await board.integrations.machineProviders.askSettings({ ...question, machineId: machine.id })).toEqual({
      ok: false,
      error: "engine isn't connected.",
    });
  });
});
