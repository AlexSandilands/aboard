import { describe, expect, it } from "vitest";
import { actorTitle, BUILTIN_IMPROVE_SKILL_BODY, SAIL_IMPROVE_TITLE } from "./improveSkill.ts";
import { OPERATIONS } from "./operations.ts";
import { SAIL_IMPROVE } from "./sail/sail.ts";

describe("Dream's name", () => {
  it("is all that changed: saved settings and history go by the same key and operation", () => {
    expect(SAIL_IMPROVE).toBe("improve_automations");
    expect(OPERATIONS.improve.label).toBe(SAIL_IMPROVE_TITLE);
  });

  it("names a run's suggestions and requests, those from before the rename too", () => {
    expect(actorTitle("improve-automations:abc12345")).toBe("Dream");
    expect(actorTitle("claude-code")).toBe("claude-code");
  });
});

describe("Dream's built-in skill", () => {
  const [, writing = ""] = BUILTIN_IMPROVE_SKILL_BODY.split("## 5. Write the change");
  const enough = writing.slice(0, writing.indexOf("No evidence, no suggestion")).replace(/\s+/g, " ");

  it("lets runs show a problem, those with no task too", () => {
    expect(enough).toContain("at least two tasks or runs show the problem");
    expect(enough).toContain("whether or not it has a task");
    expect(enough).toContain("one task or run shows it at real cost");
  });

  it("takes everything it is told to look for in the texts as enough, with no task needed", () => {
    expect(enough).toContain("repeats or contradicts itself or another text: quote both passages");
    expect(enough).toContain(
      "outdated, shown as section 3 asks: one run where it no longer worked, or the later passage",
    );
  });
});
