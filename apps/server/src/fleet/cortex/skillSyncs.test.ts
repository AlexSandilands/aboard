import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND, heldForUpdateReason, SKILLS_SYNC_OPERATION } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activeJobs } from "../../integrations/loopMonitor.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { signInBrowser } from "../../test/signIn.ts";

// Cortex sends each connected machine the board's skills as `skills.sync`, and keeps what it answered for the Fleet
// card and Settings › Skills (docs/features/mcp.md#the-boards-skills).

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
  it("sends a new install the skills as it connects, though the old one had them just now", async () => {
    const t = await pair();
    t.syncs.connected(t.machine.id);
    await t.syncs.idle();
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-skill-syncs-new-`));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    await t.replaceMachine({ userHome: home });
    t.syncs.connected(t.machine.id);
    await t.syncs.idle();
    expect(t.asked()).toBe(2);
    expect(existsSync(join(home, ".claude", "skills", BRAND.id, "SKILL.md"))).toBe(true);
  });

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
  it("sends the new list after a skill changes or is switched", async () => {
    const { board, syncs, read } = await pair();
    const changed = async () => {
      syncs.changed();
      await syncs.idle();
    };
    board.services.skills.add({ body: SKILL });
    await changed();
    expect(read("triage")).toContain("Look at each defect.");

    board.services.skills.setOn("triage", false);
    board.services.skills.setOn(`${BRAND.id}-plan`, false);
    await changed();
    expect([read("triage"), read(`${BRAND.id}-plan`)]).toEqual([null, null]);
    expect(read(BRAND.id)).not.toBeNull();

    board.services.skills.setOn("triage", true);
    await changed();
    expect(read("triage")).toContain("Look at each defect.");
  });

  it("puts a built-in changed on the machine right by itself, and leaves the user's own changed there", async () => {
    const { board, machine, syncs, read, put } = await pair();
    board.services.skills.add({ body: SKILL });
    await syncs.sync(machine.id);
    put(BRAND.id, "---\nname: x\n---\nMy own way.");
    put("triage", "---\nname: triage\n---\nMy own way.");
    const view = await syncs.sync(machine.id);
    expect(view.harnesses.find((h) => h.harness === "claude")?.differs).toEqual(["triage"]);
    expect(read(BRAND.id)).toBe(board.services.skills.get(BRAND.id).body);
    expect(read("triage")).toContain("My own way.");
  });

  it("makes the version changed on the machine the skill for every machine, from the agent app that has it", async () => {
    const { board, machine, syncs, home, read } = await pair();
    board.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true },
        { id: "codex", enabled: true },
      ],
    });
    board.services.skills.add({ body: SKILL });
    await syncs.sync(machine.id);
    await expect(syncs.keep(machine.id, "triage")).rejects.toThrow(/hasn't been changed on engine/);
    const mine = "---\nname: triage\n---\nMy own way.";
    writeFileSync(join(home, ".codex", "skills", "triage", "SKILL.md"), mine);
    await syncs.sync(machine.id);
    expect(await syncs.keep(machine.id, "triage")).toMatchObject({ name: "triage", body: mine, source: "user" });
    const after = await syncs.sync(machine.id);
    expect(after.harnesses.flatMap((h) => h.differs)).toEqual([]);
    expect(read("triage")).toBe(mine);
  });

  it("keeps the version the user picks where two agent apps changed it differently, and leaves the other a conflict", async () => {
    const { board, machine, syncs, home, read, put } = await pair();
    board.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true },
        { id: "codex", enabled: true },
      ],
    });
    board.services.skills.add({ body: SKILL });
    await syncs.sync(machine.id);
    const inClaude = "---\nname: triage\n---\nClaude's way.";
    const inCodex = "---\nname: triage\n---\nCodex's way.";
    put("triage", inClaude);
    writeFileSync(join(home, ".codex", "skills", "triage", "SKILL.md"), inCodex);
    await syncs.sync(machine.id);
    await expect(syncs.keep(machine.id, "triage")).rejects.toThrow(
      "triage was changed in Claude Code and Codex on engine: pick whose version to keep",
    );
    const owner = await signInBrowser(board);
    const kept = await owner.request(`/api/skill-sync/${machine.id}/skills/triage/keep`, {
      method: "POST",
      json: { harness: "codex" },
    });
    expect(await kept.json()).toMatchObject({ body: inCodex });
    const after = await syncs.sync(machine.id);
    expect(after.harnesses.map((h) => [h.harness, h.differs])).toEqual([
      ["claude", ["triage"]],
      ["codex", []],
    ]);
    expect(read("triage")).toBe(inClaude);
    // The one left is the only one now, and the server's version settles it.
    await expect(syncs.keep(machine.id, "triage", "codex")).rejects.toThrow("hasn't been changed in Codex on engine");
    await syncs.sync(machine.id, { overwrite: ["triage"] });
    expect(read("triage")).toBe(inCodex);
  });

  it("keeps neither of two versions from a machine too old to say whose it sent", async () => {
    const { board, machine, syncs, home, put } = await pair();
    board.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true },
        { id: "codex", enabled: true },
      ],
    });
    board.services.skills.add({ body: SKILL });
    await syncs.sync(machine.id);
    put("triage", "---\nname: triage\n---\nClaude's way.");
    writeFileSync(join(home, ".codex", "skills", "triage", "SKILL.md"), "---\nname: triage\n---\nCodex's way.");
    await syncs.sync(machine.id);
    vi.spyOn(board.integrations.remoteWork, "taskless").mockResolvedValueOnce({
      skill: { name: "triage", body: "---\nname: triage\n---\nClaude's way." },
    });
    await expect(syncs.keep(machine.id, "triage", "codex")).rejects.toThrow(/can't say whose version/);
    expect(board.services.skills.get("triage").body).toBe(SKILL);
  });

  it("keeps no machine's version of a built-in, nor the server's own from a machine too old to read one app's", async () => {
    const { board, machine, syncs, put } = await pair();
    board.services.skills.add({ body: SKILL });
    await expect(syncs.keep(machine.id, BRAND.id)).rejects.toMatchObject({ code: "VALIDATION" });
    await syncs.sync(machine.id);
    put("triage", "---\nname: triage\n---\nMy own way.");
    await syncs.sync(machine.id);
    vi.spyOn(board.integrations.remoteWork, "taskless").mockResolvedValueOnce({
      skill: { name: "triage", body: SKILL },
    });
    await expect(syncs.keep(machine.id, "triage")).rejects.toThrow(/update it first/);
    vi.spyOn(board.integrations.fleet, "can").mockReturnValue(false);
    await expect(syncs.keep(machine.id, "triage")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(board.services.skills.get("triage").body).toBe(SKILL);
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

  it("syncs a machine that connects again soon when its skills changed while it was away, or its last sync failed", async () => {
    const { board, machine, syncs, asked, read } = await pair();
    syncs.connected(machine.id);
    await syncs.idle();
    expect(asked()).toBe(1);
    // Changed while it was away: changed() reaches only the machines connected then.
    board.services.skills.add({ body: SKILL });
    syncs.connected(machine.id);
    await syncs.idle();
    expect(asked()).toBe(2);
    expect(read("triage")).toContain("Look at each defect.");

    const taskless = vi.spyOn(board.integrations.remoteWork, "taskless").mockRejectedValueOnce(new Error("gone"));
    await syncs.sync(machine.id);
    expect(syncs.get(machine.id).state).toBe("failed");
    taskless.mockClear();
    syncs.connected(machine.id);
    await syncs.idle();
    expect(taskless).toHaveBeenCalledTimes(1);
    expect(syncs.get(machine.id).state).toBe("synced");
  });

  it("writes over a copy changed on the machine only in the sync Overwrite asked for, even when that one failed", async () => {
    const { board, machine, syncs, read, put } = await pair();
    board.services.skills.add({ body: SKILL });
    await syncs.sync(machine.id);
    put("triage", "---\nname: triage\n---\nMy own way.");
    vi.spyOn(board.integrations.remoteWork, "taskless").mockRejectedValueOnce(new Error("no space left."));
    expect((await syncs.sync(machine.id, { overwrite: ["triage"] })).state).toBe("failed");
    // The next sync, of a change elsewhere, leaves the user's copy as it is.
    board.services.skills.update("triage", SKILL.replace("each", "every"));
    const later = await syncs.sync(machine.id);
    expect(later.harnesses.find((h) => h.harness === "claude")?.differs).toEqual(["triage"]);
    expect(read("triage")).toContain("My own way.");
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

  it("sends nothing to a machine that waits for Cortex to update, and what changed once it is let go", async () => {
    const { board, machine, syncs, asked, read, put } = await pair();
    board.services.skills.add({ body: SKILL });
    await syncs.sync(machine.id);
    put("triage", "---\nname: triage\n---\nMy own way.");
    const before = asked();
    const held = vi.spyOn(board.services.fleet, "heldForUpdate").mockReturnValue(true);
    const refused = { code: "CONFLICT", message: heldForUpdateReason("engine") };
    await expect(syncs.sync(machine.id, { overwrite: ["triage"] })).rejects.toMatchObject(refused);
    board.services.skills.add({ body: SKILL.replace("triage", "sort") });
    syncs.changed();
    await syncs.idle();
    syncs.connected(machine.id);
    await syncs.idle();
    expect([asked(), read("sort")]).toEqual([before, null]);
    expect(syncs.get(machine.id)).toMatchObject({ state: "synced", error: null });
    held.mockReturnValue(false);
    syncs.connected(machine.id);
    await syncs.idle();
    expect(read("sort")).toContain("Look at each defect.");
    // The Overwrite that was refused is asked for again, not remembered.
    expect(read("triage")).toContain("My own way.");
  });

  it("keeps the error of a sync that failed", async () => {
    const { board, machine, syncs } = await pair();
    vi.spyOn(board.integrations.remoteWork, "taskless").mockRejectedValue(new Error("no space left."));
    const view = await syncs.sync(machine.id);
    expect(view).toMatchObject({ state: "failed", error: "Couldn't sync the skills on engine: no space left." });
  });

  it("isn't named in the freeze log while it waits for the machine to answer", async () => {
    const { board, machine, syncs } = await pair();
    let fail!: (error: Error) => void;
    vi.spyOn(board.integrations.remoteWork, "taskless").mockImplementation(
      () => new Promise((_, reject) => (fail = reject)),
    );
    const before = activeJobs();
    const going = syncs.sync(machine.id);
    expect(syncs.get(machine.id).state).toBe("syncing");
    expect(activeJobs()).toEqual(before);
    fail(new Error("gone"));
    expect((await going).state).toBe("failed");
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

    const off = await board.request("/api/skill-library/triage/switch", { method: "PUT", ...json({ on: false }) });
    expect(await off.json()).toMatchObject({ name: "triage", on: false });
    const kept = await board.request(`/api/skill-sync/${machine.id}/skills/triage/keep`, {
      method: "POST",
      ...json({}),
    });
    expect(kept.status).toBe(409);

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

  it("are read by any credential, changed only by the owner's browser, and closed to a machine's", async () => {
    const { board, machine } = await pair();
    board.services.skills.add({ body: SKILL });
    const json = (body: unknown) => ({ json: body });
    // `board.request` is an agent's credential on Cortex.
    for (const [method, path, body] of [
      ["POST", "/api/skill-library", { body: SKILL.replace("triage", "other") }],
      ["PUT", "/api/skill-library/triage", { body: SKILL }],
      ["DELETE", "/api/skill-library/triage", undefined],
      ["PUT", "/api/skill-library/triage/switch", { on: false }],
      ["POST", `/api/skill-sync/${machine.id}/skills/triage/keep`, {}],
      ["POST", `/api/skill-sync/${machine.id}/sync`, { overwrite: ["triage"] }],
    ] as const) {
      const res = await board.request(path, { method, ...(body ? json(body) : {}) });
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
    expect(board.services.skills.get("triage")).toMatchObject({ body: SKILL, on: true });
    for (const path of ["/api/skill-library", "/api/skill-sync", "/api/skills"]) {
      expect([path, (await board.request(path)).status]).toEqual([path, 200]);
    }
    const { token } = board.services.devices.add({ kind: "runner", name: "spare" });
    const asRunner = { headers: { authorization: `Bearer ${token}` } };
    for (const path of ["/api/skill-library", "/api/skill-sync", "/api/skills"]) {
      expect([path, (await board.request(path, asRunner)).status]).toEqual([path, 403]);
    }
  });
});

describe("a machine removed while its skills sync", () => {
  it("leaves the sync waiting behind it to end quietly, rejecting nobody's promise", async () => {
    const made = await createBoardAndRunner({});
    const { board, machine } = made;
    board.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
    const syncs = board.integrations.skillSyncs;
    let fail: (e: Error) => void = () => {};
    vi.spyOn(board.integrations.remoteWork, "taskless").mockImplementation(
      () => new Promise((_, reject) => (fail = reject)),
    );
    const unhandled: unknown[] = [];
    const on = (e: unknown) => unhandled.push(e);
    const before = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", on);
    try {
      board.services.skills.add({ body: SKILL });
      syncs.changed();
      await new Promise((resolve) => setTimeout(resolve, 700));
      board.services.skills.update("triage", `${SKILL} More.`);
      syncs.changed();
      await new Promise((resolve) => setTimeout(resolve, 700));
      await board.integrations.fleet.remove(machine.id);
      fail(new Error("the machine's connection dropped"));
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      process.off("unhandledRejection", on);
      for (const listener of before) process.on("unhandledRejection", listener);
      made.stop();
    }
    expect(unhandled).toEqual([]);
  });
});
