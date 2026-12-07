import { describe, expect, it } from "vitest";
import { missingImageText } from "./missingImage.logic";

describe("missingImageText", () => {
  it("names the machine holding the task", () => {
    expect(missingImageText("engine")).toBe("On engine, not here yet");
  });

  it("says the image is missing for a task the board has", () => {
    expect(missingImageText(null)).toBe("Image missing");
    expect(missingImageText(undefined)).toBe("Image missing");
    expect(missingImageText("")).toBe("Image missing");
  });
});
