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

  it("marks a suggestion stale instead of applying it when the text changed after the agent read it", () => {
    const h = setup();
    const { suggestion } = suggestFor(h, h.key, "Review it once.");
    h.s.skills.update("review-loop", "---\nname: review-loop\n---\n\nEdited by hand.\n");
    expect(h.s.suggestions.list().items[0]?.current).toBe("changed");
    const result = h.s.suggestions.accept(suggestion.id, "user");
    expect(result.status).toBe("stale");
    expect(h.s.skills.get("review-loop").body).toContain("Edited by hand.");
  });

  it("rejects without writing", () => {
    const h = setup();
    const { suggestion } = suggestFor(h, h.key, "Review it once.");
    expect(h.s.suggestions.reject(suggestion.id, "user").status).toBe("rejected");
    expect(h.s.skills.get("review-loop").body).toContain("Review it twice.");
    expect(h.s.suggestions.list().open).toBe(0);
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
