import { describe, expect, it } from "vitest";
import { actorTitle, SAIL_IMPROVE_TITLE } from "./improveSkill.ts";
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
