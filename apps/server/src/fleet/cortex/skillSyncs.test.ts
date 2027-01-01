import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND, SKILLS_SYNC_OPERATION } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  it("writes over a copy changed on the machine only in the sync Overwrite asked for, even when that one failed", async () => {
    const { board, machine, syncs, read, put } = await pair();
    board.services.skills.add({ body: SKILL });
    await syncs.sync(machine.id);
    put("triage", "---\nname: triage\n---\nMy own way.");
    put(BRAND.id, "---\nname: x\n---\nMy own way.");
    vi.spyOn(board.integrations.remoteWork, "taskless").mockRejectedValueOnce(new Error("no space left."));
    expect((await syncs.sync(machine.id, { overwrite: ["triage"] })).state).toBe("failed");
    // The next sync, of a change elsewhere, leaves the user's copy as it is, and puts a built-in right by itself.
    board.services.skills.update("triage", SKILL.replace("each", "every"));
    const later = await syncs.sync(machine.id);
    expect(later.harnesses.find((h) => h.harness === "claude")?.differs).toEqual(["triage"]);
    expect(read("triage")).toContain("My own way.");
    expect(read(BRAND.id)).toBe(board.services.skills.get(BRAND.id).body);
    // Asked again, it is written over.
    const overwritten = await syncs.sync(machine.id, { overwrite: ["triage"] });
    expect(overwritten.harnesses.find((h) => h.harness === "claude")?.differs).toEqual([]);
    expect(read("triage")).toContain("every defect");
  });

  it("keeps the changed copy the user picks for every machine, and never one it can't tell whose it is", async () => {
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

    await expect(syncs.keep(machine.id, "triage")).rejects.toThrow("pick whose version to keep");
    await expect(syncs.keep(machine.id, BRAND.id)).rejects.toMatchObject({ code: "VALIDATION" });
    // An older machine sends the first copy it finds without saying whose, or even the server's own.
    const older = vi.spyOn(board.integrations.remoteWork, "taskless");
    older.mockResolvedValueOnce({ skill: { name: "triage", body: inClaude } });
    await expect(syncs.keep(machine.id, "triage", "codex")).rejects.toThrow(/can't say whose version/);
    older.mockResolvedValueOnce({ skill: { name: "triage", body: SKILL }, harness: "codex" });
    await expect(syncs.keep(machine.id, "triage", "codex")).rejects.toThrow(/update it first/);
    expect(board.services.skills.get("triage").body).toBe(SKILL);

    const owner = await signInBrowser(board);
    const kept = await owner.request(`/api/skill-sync/${machine.id}/skills/triage/keep`, {
      method: "POST",
      json: { harness: "codex" },
    });
    expect(await kept.json()).toMatchObject({ body: inCodex, source: "user" });
    // The other app's copy is still the user's: a conflict until they settle it.
    const after = await syncs.sync(machine.id);
    expect(after.harnesses.map((h) => [h.harness, h.differs])).toEqual([
      ["claude", ["triage"]],
      ["codex", []],
    ]);
    expect(read("triage")).toBe(inClaude);
  });
});

describe("the skill routes", () => {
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
