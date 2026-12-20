import { describe, expect, it } from "vitest";
import { BRAND } from "./brand.ts";
import { isSailSessionName, sailSessionName } from "./sail/sail.ts";
import { saysFixGaveUp } from "./reviews/prFix.ts";
import { isSailMarked, parseSailReply, startsWithSailMark } from "./reviews/prReview.ts";
import { parseControlCommand, parseReviewMarker } from "./reviews/repoPrReview.ts";
import { renamedActor, renamedDump, renamedNotificationKey, renamedSettingKey } from "./legacyNames.ts";

// What Autopilot wrote, read after its rename to Sail (docs/decisions/0024). A change log entry's side is in
// workingCopies.test.ts.

describe("names from before the rename", () => {
  it("renames only what it knows", () => {
    expect([renamedActor("autopilot"), renamedActor("claude-code")]).toEqual(["sail", "claude-code"]);
    expect([renamedSettingKey("autopilotEngine"), renamedSettingKey("theme")]).toEqual(["sailEngine", "theme"]);
    expect(renamedActor("toString")).toBe("toString");
    expect(
      ["autopilot:r1", "autopilot-paused:fix_prs:p1:", "autopilotish", "request:autopilot:1"].map(
        renamedNotificationKey,
      ),
    ).toEqual(["sail:r1", "sail-paused:fix_prs:p1:", "autopilotish", "request:autopilot:1"]);
  });

  it("puts a dump's renamed tables right and leaves their rows to the migration", () => {
    const rows = [{ scope_kind: "board", automation: "fix_prs" }];
    expect(
      renamedDump({
        manifest: { schemaVersion: "068_x", counts: { autopilot_settings: 1, task_events: 2, tasks: 3 } },
        autopilot_settings: rows,
        tasks: [{ task: { autopilot: 1 } }],
        task_events: [],
      }),
    ).toEqual({
      manifest: { schemaVersion: "068_x", counts: { sail_settings: 1, logbook_entries: 2, tasks: 3 } },
      sail_settings: rows,
      tasks: [{ task: { autopilot: 1 } }],
      logbook_entries: [],
    });
    expect(renamedDump("nonsense")).toBe("nonsense");
  });

  it("reads posts on a pull request as Sail's", () => {
    const mark = `📋 ${BRAND.name} Autopilot`;
    expect(isSailMarked(`${mark} review\n\nLooks good`)).toBe(true);
    expect(startsWithSailMark(`\n${mark} · major\n\nThis races.`)).toBe(true);
    expect(parseSailReply(`${mark} · fixed in abc1234`)).toEqual({ kind: "fixed", sha: "abc1234" });
    expect(parseSailReply(`${mark} · declined: by design`)).toEqual({ kind: "declined" });
    expect(parseReviewMarker("x\n<!-- autopilot-review head=abc verdict=approve round=2 -->")).toEqual({
      head: "abc",
      verdict: "approve",
      round: "2",
    });
    expect(parseControlCommand("/autopilot stop")).toBe("stop");
    expect(saysFixGaveUp("Autopilot gave up on PR #9: three attempts", 9)).toBe(true);
    expect(saysFixGaveUp("Autopilot gave up on PR #90: three attempts", 9)).toBe(false);
  });

  it("knows a session it started by either name", () => {
    for (const name of [
      "Autopilot session",
      "Autopilot · Improve automations",
      "#7 Add a cart · Autopilot: Fix PRs · PR #9",
    ]) {
      expect(isSailSessionName(name)).toBe(true);
    }
    expect(isSailSessionName(sailSessionName("Fix PRs", { number: 7, title: "Add a cart" }))).toBe(true);
    expect(isSailSessionName("Planning #7: Autopilot docs")).toBe(false);
  });
});
