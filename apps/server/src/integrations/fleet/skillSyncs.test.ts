import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND, SKILLS_SYNC_OPERATION } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { signInBrowser } from "../../test/signIn.ts";

// Cortex sends each connected machine the board's skills as `skills.sync`, and keeps what it answered for the Fleet
// card and Settings › Agents › Skills (docs/features/agent-sessions.md#skills).

const SKILL = "---\nname: triage\ndescription: Triage defects\n---\nLook at each defect.";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

async function pair() {
  const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-skill-syncs-`));
  const made = await createBoardAndRunner({ runnerUserHome: home });
  cleanups.push(made.stop, () => rmSync(home, { recursive: true, force: true }));
  made.board.services.settings.update({ providers: [{ id: "claude-code", enabled: true }] });
  const at = (name: string) => join(home, ".claude", "skills", name, "SKILL.md");
  const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : null);
  const put = (name: string, text: string) => {
    mkdirSync(dirname(at(name)), { recursive: true });
    writeFileSync(at(name), text);
  };
  const syncs = made.board.integrations.skillSyncs;
  const taskless = vi.spyOn(made.board.integrations.remoteWork, "taskless");
  const asked = () => taskless.mock.calls.filter(([, , spec]) => spec.id === SKILLS_SYNC_OPERATION.id).length;
  return { ...made, syncs, home, at, read, put, asked };
}

describe("the board's skills on its machines", () => {
  it("installs the built-ins and the board's own skills on Sync now, and says so on the machine", async () => {
    const { board, machine, syncs, read } = await pair();
    board.services.skills.add({ body: SKILL });
    const view = await syncs.sync(machine.id);
    expect(view).toMatchObject({ machineId: machine.id, machineName: "engine", state: "synced", error: null });
    const claude = view.harnesses.find((h) => h.harness === "claude");
    expect(claude?.installed).toEqual(expect.arrayContaining([BRAND.id, `${BRAND.id}-review`, "triage"]));
    expect(claude?.differs).toEqual([]);
    expect(read("triage")).toContain("Look at each defect.");
    expect(read(BRAND.id)).toContain(`name: ${BRAND.id}`);
    expect(syncs.list()).toEqual([view]);
    expect(board.events).toContainEqual({ type: "fleet.changed" });
  });

  it("reports a copy changed on the machine, and writes over it only when asked", async () => {
    const { board, machine, syncs, read, put } = await pair();
    board.services.skills.add({ body: SKILL });
    await syncs.sync(machine.id);
    put("triage", "---\nname: triage\n---\nMy own way.");
    board.services.skills.update("triage", SKILL.replace("each", "every"));
    const differs = await syncs.sync(machine.id);
    expect(differs.harnesses.find((h) => h.harness === "claude")?.differs).toEqual(["triage"]);
    expect(read("triage")).toContain("My own way.");
    const overwritten = await syncs.sync(machine.id, { overwrite: ["triage"] });
    expect(overwritten.harnesses.find((h) => h.harness === "claude")?.differs).toEqual([]);
    expect(read("triage")).toContain("every defect");
  });

  // integrations/index.ts calls changed() on `skills.changed` and `providers.changed`, with its pollers on.
  it("sends the new list after a skill or a machine's choice changes", async () => {
    const { board, machine, syncs, read } = await pair();
    const changed = async () => {
      syncs.changed();
      await syncs.idle();
    };
    board.services.skills.add({ body: SKILL });
    await changed();
    expect(read("triage")).toContain("Look at each defect.");

    board.services.skills.setChoice(machine.id, "triage", { mode: "override", body: "Mine on this machine." });
    await changed();
    expect(read("triage")).toContain("Mine on this machine.");

    board.services.skills.setChoice(machine.id, "triage", { mode: "off" });
    await changed();
    expect(read("triage")).toBeNull();
    expect(syncs.get(machine.id).choices).toEqual([expect.objectContaining({ name: "triage", mode: "off" })]);
  });

  it("syncs a machine when it connects, but not again within half an hour", async () => {
    const { machine, syncs, clock, asked } = await pair();
    syncs.connected(machine.id);
    await syncs.idle();
    expect(asked()).toBe(1);
    expect(syncs.get(machine.id).state).toBe("synced");
    syncs.connected(machine.id);
    await syncs.idle();
    expect(asked()).toBe(1);
    clock.now = new Date(clock.now.getTime() + 31 * 60_000);
    syncs.connected(machine.id);
    await syncs.idle();
    expect(asked()).toBe(2);
  });

  it("refuses Sync now for a machine that can't take one, and shows it as such", async () => {
    const { board, machine, syncs, asked } = await pair();
    vi.spyOn(board.integrations.fleet, "can").mockReturnValue(false);
    await expect(syncs.sync(machine.id)).rejects.toMatchObject({ code: "CONFLICT" });
    syncs.connected(machine.id);
    await syncs.idle();
    expect(asked()).toBe(0);
    expect(syncs.get(machine.id).state).toBe("unsupported");
  });

  it("keeps the error of a sync that failed", async () => {
    const { board, machine, syncs } = await pair();
    vi.spyOn(board.integrations.remoteWork, "taskless").mockRejectedValue(new Error("no space left."));
    const view = await syncs.sync(machine.id);
    expect(view).toMatchObject({ state: "failed", error: "Couldn't sync the skills on engine: no space left." });
  });

  it("reads one of the machine's own skills, and says when it has none of that name", async () => {
    const { machine, syncs, put } = await pair();
    put("deploy", "---\nname: deploy\ndescription: Ship it\n---\nShip.");
    expect(await syncs.read(machine.id, "deploy")).toEqual({
      name: "deploy",
      body: "---\nname: deploy\ndescription: Ship it\n---\nShip.",
    });
    expect(await syncs.read(machine.id, "nothing")).toBeNull();
  });
});

describe("the skill routes", () => {
  it("adds, changes and removes the owner's skills, and lists each machine's state", async () => {
    const { board: h, machine } = await pair();
    // The library is the owner's to change: their browser, signed in.
    const board = await signInBrowser(h);
    const json = (body: unknown) => ({
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const added = await board.request("/api/skill-library", { method: "POST", ...json({ body: SKILL }) });
    expect(added.status).toBe(201);
    expect(await added.json()).toMatchObject({ name: "triage", source: "user" });

    const library = (await (await board.request("/api/skill-library")).json()) as Array<{ name: string }>;
    expect(library.map((s) => s.name)).toContain("triage");
    expect(library.map((s) => s.name)).toContain(`${BRAND.id}-plan`);

    const changed = await board.request("/api/skill-library/triage", { method: "PUT", ...json({ body: SKILL }) });
    expect(changed.status).toBe(200);

    const off = await board.request(`/api/skill-sync/${machine.id}/skills/triage`, {
      method: "PUT",
      ...json({ mode: "off" }),
    });
    expect(await off.json()).toMatchObject({ machineId: machine.id, choices: [{ name: "triage", mode: "off" }] });

    const synced = await board.request(`/api/skill-sync/${machine.id}/sync`, { method: "POST", ...json({}) });
    expect(await synced.json()).toMatchObject({ state: "synced" });
    expect(await (await board.request("/api/skill-sync")).json()).toEqual([
      expect.objectContaining({ machineId: machine.id, state: "synced" }),
    ]);

    const skills = (await (await board.request("/api/skills")).json()) as Array<{ name: string; root: string }>;
    expect(skills).toContainEqual(expect.objectContaining({ name: "triage", root: "The board's skills" }));

    expect((await board.request("/api/skill-library/triage", { method: "DELETE" })).status).toBe(204);
    const builtin = await board.request(`/api/skill-library/${BRAND.id}`, { method: "DELETE" });
    expect(builtin.status).toBe(400);
  });
});
