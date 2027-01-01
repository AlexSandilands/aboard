import { expect, it } from "vitest";
import { syncBlurInputDraft } from "./blurInput.logic";

// A field saves its draft on blur when it differs from the saved value, so a stale one would undo what was saved meanwhile.
it("takes a value saved elsewhere (the setup guide, another window) over its draft, and keeps typing otherwise", () => {
  expect(syncBlurInputDraft("", "", "https://example.com/backup.git")).toBe("https://example.com/backup.git");
  expect(syncBlurInputDraft("half edit", "old", "")).toBe("");
  expect(syncBlurInputDraft("half edit", "saved", "saved")).toBe("half edit");
});
