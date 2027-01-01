import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

describe("switches", () => {
  it("can't silence what the backup did", () => {
    const { services: s } = createTestHarness();
    s.settings.update({
      notifications: {
        switches: { needs_you: false, pull_requests: false, sail_trouble: false, quiet: false, news: false },
      },
    });
    s.notifications.notify({ kind: "backup_notice", title: "Set aside", body: "", dedupeKey: "b" });
    s.notifications.notify({ kind: "agent_request", title: "Look", body: "", dedupeKey: "r" });
    expect(s.notifications.list().items.map((n) => n.kind)).toEqual(["backup_notice"]);
  });
});
