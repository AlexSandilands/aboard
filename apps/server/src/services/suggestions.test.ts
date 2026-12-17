import { BUILTIN_REVIEW_SKILL_NAME } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";
import { promptHash } from "./suggestions.ts";

/** A Cortex holding one skill of the user's, `review-loop`, chosen as the board's review skill. */
function setup(opts: { crlf?: boolean } = {}) {
  const h = createTestHarness();
  const eol = opts.crlf ? "\r\n" : "\n";
  h.services.skills.add({ body: ["---", "name: review-loop", "---", "", "Review it twice.", ""].join(eol) });
  h.services.settings.update({
    reviewSkill: { source: "global", name: "review-loop", path: "~/.claude/skills/review-loop/SKILL.md" },
  });
  return { ...h, s: h.services, key: "skill:review-loop" };
}

const suggestFor = (h: ReturnType<typeof setup>, key: string, proposed: string, actor = "improver") => {
  const { hash } = h.s.suggestions.read(key);
  return h.s.suggestions.suggest(
    { target: key, baseHash: hash, proposed, rationale: "Shorter.", evidence: ["#1"] },
    actor,
  );
};

const BUILTIN_REVIEW = `skill:${BUILTIN_REVIEW_SKILL_NAME}`;

describe("suggestions", () => {
  it("lists the board's skills Settings and custom automations use, and automations' prompts, with where each is used", () => {
    const h = setup();
    h.s.skills.add({ body: "---\nname: triage\n---\n\nTriage.\n" });
    const project = h.s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    const custom = h.s.customAutomations.create({
      name: "Triage",
      trigger: { kind: "status_change", to: "review" },
      projectIds: [project.id],
      action: { kind: "agent", prompt: "Look at {{task.title}}.", skill: "triage" },
    });
    // A skill only a machine has: nothing the board could write.
    h.s.customAutomations.create({
      name: "Theirs",
      trigger: { kind: "status_change", to: "review" },
      action: { kind: "agent", prompt: "Hello.", skill: "on-the-laptop" },
    });

    const listed = h.s.suggestions.editable();
    expect(listed.map((p) => [p.key, p.usedBy, p.builtin])).toEqual([
      [h.key, ["Review skill (board)"], false],
      [`skill:${BUILTIN_REVIEW_SKILL_NAME.replace("review", "plan")}`, ["Planning skill (board)"], true],
      [`automation:${custom.id}`, ["Custom automation Triage"], false],
      ["skill:triage", ["Skill of custom automation Triage"], false],
      [expect.stringMatching(/^automation:/), ["Custom automation Theirs"], false],
    ]);
    expect(h.s.suggestions.read(`automation:${custom.id}`).text).toBe("Look at {{task.title}}.");
    expect(h.s.suggestions.read("skill:triage").text).toContain("Triage.");
  });

  it("refuses targets it doesn't list, so a suggestion can't name any skill", () => {
    const h = setup();
    h.s.skills.add({ body: "---\nname: unused\n---\n\nMine.\n" });
    expect(() => h.s.suggestions.read("skill:unused")).toThrow(/not found/i);
    expect(() => h.s.suggestions.read("skill:/home/me/notes.md")).toThrow(/not found/i);
    expect(() =>
      h.s.suggestions.suggest(
        { target: "skill:unused", baseHash: promptHash("Mine."), proposed: "theirs", rationale: "x" },
        "agent",
      ),
    ).toThrow(/not found/i);
  });

  it("records a suggestion and notifies, and refuses a stale hash or an unchanged text", () => {
    const h = setup();
    const before = h.events.length;
    const { suggestion, replaced } = suggestFor(h, h.key, "Review it once.");
    expect(replaced).toBeNull();
    expect(suggestion).toMatchObject({
      status: "open",
      title: "Skill review-loop",
      evidence: ["#1"],
      actor: "improver",
    });
    const published = h.events.slice(before);
    expect(published).toContainEqual({ type: "suggestions.changed", open: 1 });
    expect(published.find((e) => e.type === "notification.created")).toMatchObject({
      notification: { kind: "suggestion", title: "Suggested change to Skill review-loop", body: "improver: Shorter." },
    });

    expect(() =>
      h.s.suggestions.suggest({ target: h.key, baseHash: "0000", proposed: "x", rationale: "x" }, "agent"),
    ).toThrow(/changed since you read it/);
    const { text, hash } = h.s.suggestions.read(h.key);
    expect(() =>
      h.s.suggestions.suggest({ target: h.key, baseHash: hash, proposed: text, rationale: "x" }, "agent"),
    ).toThrow(/same as the current text/);
  });

  it("refuses a change to a CRLF skill that only changes its line endings", () => {
    const h = setup({ crlf: true });
    const { text, hash } = h.s.suggestions.read(h.key);
    expect(text).toContain("\r\n");
    expect(() =>
      h.s.suggestions.suggest(
        { target: h.key, baseHash: hash, proposed: text.replace(/\r\n/g, "\n"), rationale: "x" },
        "agent",
      ),
    ).toThrow(/same as the current text/);
  });

  it("keeps each piece of evidence once", () => {
    const h = setup();
    const { hash } = h.s.suggestions.read(h.key);
    const { suggestion } = h.s.suggestions.suggest(
      { target: h.key, baseHash: hash, proposed: "Once.", rationale: "x", evidence: ["#1", "#1 ", "#2"] },
      "agent",
    );
    expect(suggestion.evidence).toEqual(["#1", "#2"]);
  });

  it("keeps one open suggestion per target: a new one supersedes the old", () => {
    const h = setup();
    const first = suggestFor(h, h.key, "One.").suggestion;
    const second = suggestFor(h, h.key, "Two.", "other");
    expect(second.replaced?.id).toBe(first.id);
    expect(h.s.suggestions.get(first.id)).toMatchObject({ status: "superseded", resolvedBy: "other" });
    const list = h.s.suggestions.list();
    expect(list.open).toBe(1);
    expect(list.items.map((s) => [s.id, s.status, s.current])).toEqual([
      [second.suggestion.id, "open", "same"],
      [first.id, "superseded", null],
    ]);
  });

  it("accepts by changing the board's skill, keeping its line endings, for every machine", () => {
    const h = setup({ crlf: true });
    const before = h.events.length;
    const { suggestion } = suggestFor(h, h.key, "---\nname: review-loop\n---\n\nReview it once.\n");
    const accepted = h.s.suggestions.accept(suggestion.id, "user");
    expect(accepted).toMatchObject({ status: "accepted", resolvedBy: "user" });
    expect(accepted.outcome).toContain("Updated the skill review-loop");
    expect(h.s.skills.get("review-loop").body).toContain("---\r\n\r\nReview it once.\r\n");
    // Machines are sent the new text by the skill sync, which follows this.
    expect(h.events.slice(before).map((e) => e.type)).toContain("skills.changed");
    expect(() => h.s.suggestions.accept(suggestion.id, "user")).toThrow(/already accepted/);
  });

  it("marks a suggestion stale instead of applying it when the text changed after the agent read it", () => {
    const h = setup();
    const { suggestion } = suggestFor(h, h.key, "Review it once.");
    h.s.skills.update("review-loop", "---\nname: review-loop\n---\n\nEdited by hand.\n");
    expect(h.s.suggestions.list().items[0]?.current).toBe("changed");
    const result = h.s.suggestions.accept(suggestion.id, "user");
    expect(result.status).toBe("stale");
    expect(h.s.skills.get("review-loop").body).toContain("Edited by hand.");
  });

  it("marks it stale when the target is no longer in use", () => {
    const h = setup();
    const { suggestion } = suggestFor(h, h.key, "Review it once.");
    h.s.settings.update({ reviewSkill: { source: "builtin" } });
    expect(h.s.suggestions.list().items[0]?.current).toBe("missing");
    expect(h.s.suggestions.accept(suggestion.id, "user").status).toBe("stale");
  });

  it("rejects without writing", () => {
    const h = setup();
    const { suggestion } = suggestFor(h, h.key, "Review it once.");
    expect(h.s.suggestions.reject(suggestion.id, "user").status).toBe("rejected");
    expect(h.s.skills.get("review-loop").body).toContain("Review it twice.");
    expect(h.s.suggestions.list().open).toBe(0);
  });

  it("updates a custom automation's prompt, refusing one with an unknown placeholder", () => {
    const h = setup();
    const custom = h.s.customAutomations.create({
      name: "Nudge",
      trigger: { kind: "stale", status: "in_progress", hours: 24 },
      action: { kind: "agent", prompt: "Nudge #{{task.number}}." },
    });
    const key = `automation:${custom.id}`;
    expect(() => suggestFor(h, key, "Nudge {{task.nope}}.")).toThrow(/isn't a placeholder/);
    const { suggestion } = suggestFor(h, key, "Nudge #{{task.number}} once.");
    h.s.suggestions.accept(suggestion.id, "user");
    expect(h.s.customAutomations.get(custom.id).action).toMatchObject({ prompt: "Nudge #{{task.number}} once." });
  });

  it("saves a change to a built-in skill as the user's own and switches what named the built-in to it", () => {
    const h = setup();
    h.s.settings.update({ reviewSkill: { source: "builtin" } });
    const project = h.s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
    h.s.projects.update(project.id, { reviewSkill: { source: "builtin" } });
    const custom = h.s.customAutomations.create({
      name: "Second look",
      trigger: { kind: "status_change", to: "review" },
      action: { kind: "agent", prompt: "Review it.", skill: BUILTIN_REVIEW_SKILL_NAME },
    });
    // A name taken by an earlier copy.
    h.s.skills.add({ name: `${BUILTIN_REVIEW_SKILL_NAME}-custom`, body: "Older copy." });

    const builtin = h.s.skills.get(BUILTIN_REVIEW_SKILL_NAME);
    expect(h.s.suggestions.read(BUILTIN_REVIEW).hash).toBe(promptHash(builtin.body));
    const { suggestion } = suggestFor(h, BUILTIN_REVIEW, "# Local review\n\nBe brief.");
    expect(h.s.suggestions.list().items[0]).toMatchObject({ builtin: true });
    const accepted = h.s.suggestions.accept(suggestion.id, "user");

    const name = `${BUILTIN_REVIEW_SKILL_NAME}-custom-2`;
    expect(accepted.outcome).toContain(name);
    expect(h.s.skills.get(name)).toMatchObject({ source: "user" });
    expect(h.s.skills.get(name).body).toContain("Be brief.");
    // The built-in itself is as the app has it.
    expect(h.s.skills.get(BUILTIN_REVIEW_SKILL_NAME).body).toBe(builtin.body);
    expect(h.s.settings.get().reviewSkill).toMatchObject({ source: "global", name });
    expect(h.s.projects.get(project.id).reviewSkill).toMatchObject({ source: "global", name });
    expect(h.s.customAutomations.get(custom.id).action).toMatchObject({ skill: name });
  });

  it("keeps no copy of a built-in skill when switching to it fails, and keeps the suggestion open", () => {
    const h = setup();
    h.s.settings.update({ reviewSkill: { source: "builtin" } });
    const { suggestion } = suggestFor(h, BUILTIN_REVIEW, "# Local review\n\nBe brief.");
    const update = vi.spyOn(h.s.settings, "update").mockImplementation(() => {
      throw new Error("settings are read-only");
    });
    expect(() => h.s.suggestions.accept(suggestion.id, "user")).toThrow(/read-only/);
    update.mockRestore();
    expect(h.s.skills.find(`${BUILTIN_REVIEW_SKILL_NAME}-custom`)).toBeNull();
    expect(h.s.suggestions.get(suggestion.id).status).toBe("open");

    // The next try takes the same name, not `-custom-2` beside an orphan.
    h.s.suggestions.accept(suggestion.id, "user");
    expect(h.s.settings.get().reviewSkill).toMatchObject({ name: `${BUILTIN_REVIEW_SKILL_NAME}-custom` });
  });

  it("leaves out an old board's suggestion to a built-in skill by its retired key, which nothing could apply", () => {
    const h = setup();
    h.db.exec(`INSERT INTO suggestions (id, target_key, title, base_text, base_hash, proposed, rationale, evidence_json,
      status, actor, created_at) VALUES ('old', 'builtin:review', 'Built-in review skill', 'a', 'b', 'c', 'd', '[]',
      'open', 'improver', '2026-01-01T00:00:00.000Z')`);
    suggestFor(h, h.key, "Review it once.");
    expect(h.s.suggestions.list()).toMatchObject({ open: 1, items: [{ targetKey: h.key }] });
    expect(() => h.s.suggestions.get("old")).toThrow(/not found/i);
  });

  it("is reached over REST by the owner: list, accept and reject", async () => {
    const h = setup();
    const { request } = await signInBrowser(h);
    const a = suggestFor(h, h.key, "Review it once.").suggestion;
    const listed = (await (await request("/api/suggestions")).json()) as { open: number };
    expect(listed.open).toBe(1);
    const res = await request(`/api/suggestions/${a.id}/reject`, { method: "POST" });
    expect(((await res.json()) as { status: string }).status).toBe("rejected");
    const b = suggestFor(h, h.key, "Review it once.").suggestion;
    const ok = await request(`/api/suggestions/${b.id}/accept`, { method: "POST" });
    expect(((await ok.json()) as { status: string }).status).toBe("accepted");
    expect((await request(`/api/suggestions/${b.id}/accept`, { method: "POST" })).status).toBe(409);
  });
});
