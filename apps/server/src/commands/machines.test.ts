import { type MachineReadinessItem } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Services } from "../services/types.ts";
import { stopServers } from "../test/boards.ts";
import { commandLine, type Ran } from "../test/commandLine.ts";

afterEach(stopServers);

const ENGINE = "11111111-1111-4111-8111-111111111111";
const SHUTTLE = "22222222-2222-4222-8222-222222222222";

const start = async () => {
  const line = await commandLine();
  const { integrations } = line.server.host.contexts()[0]!;
  const { services } = line;
  const engine = services.fleet.add({
    instanceId: ENGINE,
    name: "engine",
    routes: [{ kind: "socket", deviceId: line.machineId }],
  });
  const facts = (asked: Ran) =>
    Object.fromEntries(asked.run!.question!.facts.map(({ label, value }) => [label, value]));
  return { ...line, integrations, engine, facts };
};

/** The way in of a second machine. */
const another = (services: Services) => [
  { kind: "socket" as const, deviceId: services.devices.add({ kind: "runner", name: "another" }).device.id },
];

/** What the machine says it is missing, as a connected one does. */
const missingTmux: MachineReadinessItem = {
  id: "tmux",
  group: "cli",
  state: "missing",
  detail: null,
  fix: { command: "brew install tmux", where: "machine" },
};

describe("machines show and check", () => {
  it("shows a machine, what it is missing with the fix to ask for, and each project's folder", async () => {
    const { own, agent, integrations, engine, services } = await start();
    const { project } = services.projects.resolveOrCreate({ repository: "github.com/me/board" });
    integrations.fleet.demoReport(engine.id, {
      os: { id: "macos", name: "macOS 27", packageManager: "brew" },
      readiness: [missingTmux],
      fixes: { sudo: "asks" },
    });
    vi.spyOn(integrations.fleet, "list").mockReturnValue({
      ...integrations.fleet.list(),
      machines: integrations.fleet.list().machines.map((m) => ({ ...m, connection: "connected" })),
    });
    const shown = await own("machines show", { machine: "Engine" });
    expect(shown.text).toMatch(/^engine\nId: +/);
    expect(shown.text).toMatch(/Tasks its agents make: +wait for you to approve them/);
    expect(shown.text).toContain("tmux: ");
    expect(shown.text).toContain("Fix: `machines fix engine install-tmux`");
    expect(shown.text).toMatch(new RegExp(`${project.title} +not known`));
    expect(shown.data).toMatchObject({ machine: { id: engine.id }, missing: [{ fix: "install-tmux" }] });
    expect((await agent("machines show", { machine: engine.id })).state).toBe("read");
    expect((await own("machines show", { machine: "bridge" })).error).toContain("There is: engine");
  });

  it("tries the connection again", async () => {
    const { agent, integrations, engine } = await start();
    const check = vi.spyOn(integrations.fleet, "check");
    expect((await agent("machines check", { machine: "engine" })).text).toMatch(/State: +/);
    expect(check).toHaveBeenCalledWith(engine.id);
  });

  it("refuses a name two machines have, and takes the id of one", async () => {
    const { own, services, engine } = await start();
    const other = services.fleet.add({ instanceId: SHUTTLE, name: "shuttle", routes: another(services) });
    services.fleet.update(other.id, { name: "engine" });
    expect((await own("machines show", { machine: "engine" })).error).toContain(engine.id);
    expect((await own("machines rename", { machine: other.id, name: "shuttle" })).state).toBe("done");
  });
});

describe("changing a machine", () => {
  it("renames one and sets its note at once for the owner, and has an agent's wait", async () => {
    const { own, agent, onMachine, answer, services, engine, facts } = await start();
    expect((await own("machines note", { machine: "engine", note: "always on" })).text).toBe("engine: always on");
    expect((await own("machines note", { machine: "engine", note: "none" })).text).toBe("engine has no note now.");
    expect((await own("machines note", { machine: "engine", note: "None" })).error).toContain("already");
    const asked = await agent("machines rename", { machine: "engine", name: "motor" });
    expect(facts(asked)).toEqual({ Name: "engine → motor" });
    expect(services.fleet.get(engine.id).name).toBe("engine");
    expect((await answer(asked)).text).toBe("engine is called motor now.");
    expect((await onMachine("machines note", { machine: "motor", note: "mine" })).state).toBe("waiting");
  });

  it("sets a project's folder once the machine has looked at it", async () => {
    const { own, agent, answer, integrations, services, engine, facts } = await start();
    const { project } = services.projects.resolveOrCreate({ repository: "github.com/me/board" });
    const args = { machine: "engine", projectId: project.title, path: "~/board" };
    expect((await own("machines folder", args)).error).toMatch(/engine hasn't answered yet/);

    const row = { projectId: project.id, title: project.title, remote: "github.com/me/board", path: null };
    const cloneUrls = [
      { url: "git@github.com:me/board.git", transport: "ssh" as const, pushes: true },
      { url: "https://github.com/me/board.git", transport: "https" as const, pushes: null },
    ];
    vi.spyOn(integrations.machineProjects, "view").mockResolvedValue({
      blocked: null,
      projects: [{ ...row, state: "not-set-up", cloneUrls, clone: null }],
    });
    const list = integrations.fleet.list();
    vi.spyOn(integrations.fleet, "list").mockReturnValue({
      ...list,
      machines: list.machines.map((m) => ({ ...m, connection: "connected" })),
    });
    const good = { ok: true, path: "~/Projects/board", branch: "main", error: null };
    const check = vi.spyOn(integrations.machineProjects, "check");
    const set = vi.spyOn(integrations.machineProjects, "set").mockResolvedValue(good);
    check.mockResolvedValueOnce({ ok: false, path: null, branch: null, error: "~/board isn't a clone of it" });
    expect((await agent("machines folder", args)).error).toBe("~/board isn't a clone of it");
    check.mockResolvedValue(good);
    const asked = await agent("machines folder", args);
    expect(facts(asked)).toEqual({ Folder: "~/Projects/board", "Branch there now": "main" });
    expect(set).not.toHaveBeenCalled();
    expect((await answer(asked)).text).toBe(`${project.title} works in ~/Projects/board on engine now.`);
    expect(set).toHaveBeenCalledWith(engine.id, project.id, "~/Projects/board");

    const clone = vi.spyOn(integrations.machineProjects, "clone").mockReturnValue();
    await own("machines clone", { ...args, over: "https" });
    expect(clone).toHaveBeenCalledWith(engine.id, project.id, { path: "~/board", url: cloneUrls[1]!.url });
    expect(facts(await agent("machines clone", args))).toEqual({ From: cloneUrls[0]!.url, Into: "~/board" });
  });

  it("asks for a fix with the command it runs, and refuses one the page wouldn't offer", async () => {
    const { own, agent, answer, integrations, engine, facts } = await start();
    const args = { machine: "engine", fix: "install-tmux" };
    expect((await own("machines fix", args)).error).toContain("can't fix things itself");
    const list = integrations.fleet.list();
    const machines = list.machines.map((m) => ({
      ...m,
      connection: "connected" as const,
      os: { id: "macos" as const, name: "macOS 27", packageManager: "brew" as const },
      readiness: [missingTmux],
      fixes: { sudo: "asks" as const },
    }));
    vi.spyOn(integrations.fleet, "list").mockReturnValue({ ...list, machines });
    vi.spyOn(integrations.fleet, "machine").mockImplementation((id) => machines.find((m) => m.id === id) ?? null);
    const asked = await agent("machines fix", args);
    expect(facts(asked)).toEqual({ Command: "brew install tmux" });
    expect((await own("machines fix", { ...args, withAgent: true })).error).toContain("isn't offered");
    const begin = vi.spyOn(integrations.machineFixes, "start").mockReturnValue();
    expect((await answer(asked)).text).toContain("Started on engine: Install tmux");
    expect(begin).toHaveBeenCalledWith(engine.id, { fix: "install-tmux", mode: "command" });
  });

  it("asks a machine to update, and says why it can't", async () => {
    const { own, agent, answer, integrations, engine } = await start();
    const refused = vi.spyOn(integrations.fleet, "updateRefusal").mockReturnValue("engine updates itself.");
    expect((await agent("machines update", { machine: "engine" })).error).toBe("engine updates itself.");
    refused.mockReturnValue(null);
    const update = { state: "waiting", targetVersion: "9.9.9", error: null } as const;
    const request = vi
      .spyOn(integrations.fleet, "requestUpdate")
      .mockResolvedValue({ ...integrations.fleet.list().machines[0]!, update });
    const done = await answer(await agent("machines update", { machine: "engine", now: true }));
    expect(done.text).toMatch(/once what runs there has ended/);
    expect(request).toHaveBeenCalledWith(engine.id, true);
    request.mockResolvedValue({
      ...integrations.fleet.list().machines[0]!,
      update: { ...update, state: "failed", error: "No room on the disk" },
    });
    expect((await own("machines update", { machine: "engine" })).error).toContain("No room on the disk");
  });
});

describe("what always waits for a yes", () => {
  it("gives a new machine's line once, to the terminal that asked, and keeps the code nowhere", async () => {
    const { own, agent, answer, look, server, services, integrations } = await start();
    expect((await own("machines add")).error).toContain("--address");
    const list = integrations.fleet.list();
    const joinAddress = { url: "http://100.1.2.3:4319", listens: true, fixed: false };
    vi.spyOn(integrations.fleet, "list").mockReturnValue({ ...list, joinAddress });
    const asked = await own("machines add");
    expect(asked.state).toBe("waiting");
    const done = await answer(asked);
    const { code } = (done.data as { join: { code: string } }).join;
    expect(done.text).toMatch(new RegExp(`connect http://100\\.1\\.2\\.3:4319 ${code}`));
    expect(services.joinCodes.issued(code)).toBe(true);

    // Neither the record nor the same terminal, a second time.
    const record = server.server.ctx.server!.db.prepare("SELECT * FROM command_runs").all();
    expect(record).toHaveLength(1);
    const later = await look(asked);
    expect(later.text).toContain("It isn't kept");
    expect(JSON.stringify([record, later, await own("history", { id: asked.run!.id })])).not.toContain(code);

    // One an agent asked for is that agent's to see, and not another terminal's.
    const theirs = await agent("machines add", { address: "https://board.example.com" });
    expect(theirs.run?.question?.facts[0]).toEqual({
      label: "The machine connects to",
      value: "https://board.example.com",
    });
    expect((await answer(theirs)).text).toContain("It isn't kept");
    expect((await look(theirs, "claude-code")).text).toContain("connect https://board.example.com ");
    expect((await look(theirs, "claude-code")).text).toContain("It isn't kept");
  });

  it("sets a machine's trust, and takes back what a higher one approved", async () => {
    const { own, answer, services, engine, server } = await start();
    const lowered = vi.spyOn(server.host, "trustLowered");
    const asked = await own("machines trust", { machine: "engine", trust: "full" });
    expect(services.machineTrust.of(services.fleet.get(engine.id)).level).toBe("ask");
    expect((await answer(asked)).text).toContain("with no step of yours");
    expect(services.machineTrust.of(services.fleet.get(engine.id)).level).toBe("full");
    expect(lowered).toHaveBeenCalled();
  });

  it("replaces a machine whose install is gone, and removes one", async () => {
    const { own, answer, services, engine, integrations, facts } = await start();
    const fresh = services.fleet.add({ instanceId: SHUTTLE, name: "engine 2", routes: another(services) });
    const refusal = vi.spyOn(integrations.fleet, "replaceRefusal").mockReturnValue("engine was still in contact.");
    const args = { machine: "engine", by: "engine 2" };
    expect((await own("machines replace", args)).error).toBe("engine was still in contact.");
    refusal.mockReturnValue(null);
    const replace = vi.spyOn(integrations.fleet, "replace").mockReturnValue(integrations.fleet.list().machines[0]!);
    const asked = await own("machines replace", args);
    expect(facts(asked)).toMatchObject({ "Tasks the old one holds": "0" });
    expect((await answer(asked)).text).toContain("The new install is engine now.");
    expect(replace).toHaveBeenCalledWith(engine.id, { id: fresh.id, instanceId: SHUTTLE }, "user");

    const remove = await own("machines remove", { machine: "engine 2" });
    expect(services.fleet.list()).toHaveLength(2);
    expect((await answer(remove)).text).toBe("Removed engine 2.");
    expect(services.fleet.list().map((m) => m.name)).toEqual(["engine"]);
  });
});
