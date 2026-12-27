import { describe, expect, it } from "vitest";
import type { ImagePreview } from "~/state/ui";
import { previewKeyStep, previewPlace, stepPreview } from "./imagePreview.logic";

const gallery = [
  { id: "a", caption: "Light" },
  { id: "b", caption: "Dark" },
  { id: "c", caption: "Phone" },
];
const at = (id: string): ImagePreview => ({ id, filename: id, taskId: "t", machineName: "Engine", gallery });

describe("the preview's place among its images", () => {
  it("says which one is open, with its caption", () => {
    expect(previewPlace(at("b"))).toEqual({ position: 2, total: 3, caption: "Dark" });
  });

  it("has none for an image opened by itself", () => {
    expect(previewPlace({ id: "a", filename: "a" })).toBeNull();
    expect(stepPreview({ id: "a", filename: "a" }, 1)).toBeNull();
  });

  it("steps both ways, keeping the task it was opened from, and stops at the ends", () => {
    expect(stepPreview(at("b"), 1)).toEqual({ ...at("c"), filename: "Phone" });
    expect(stepPreview(at("b"), -1)).toEqual({ ...at("a"), filename: "Light" });
    expect(stepPreview(at("a"), -1)).toBeNull();
    expect(stepPreview(at("c"), 1)).toBeNull();
  });
});

describe("previewKeyStep", () => {
  const key = (name: string, held = {}) =>
    previewKeyStep({ key: name, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...held });

  it("steps with the left and right arrows, and leaves other keys and shortcuts alone", () => {
    expect([key("ArrowRight"), key("ArrowLeft"), key("ArrowDown"), key("Escape")]).toEqual([1, -1, 0, 0]);
    expect(key("ArrowLeft", { altKey: true })).toBe(0);
  });
});
