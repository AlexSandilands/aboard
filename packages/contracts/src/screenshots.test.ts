import { describe, expect, it } from "vitest";
import { attachmentToken } from "./attachments.ts";
import { imageCaption, isUiTask, planScreenshots } from "./screenshots.ts";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const step = (title: string, notes: string | null = null) => ({ title, notes });

describe("planScreenshots", () => {
  it("lists screen capture steps' images first, then the plan's order, each image once", () => {
    const phases = [
      { steps: [step("Build the menu", `Before: ${attachmentToken(id(1), "Before")}`), step("Test it")] },
      {
        steps: [
          step("Screen capture", `${attachmentToken(id(2), "menu-open.jpg")}\n\n${attachmentToken(id(3), "Phone")}`),
          step("Docs", `${attachmentToken(id(2), "again")} ${attachmentToken(id(4))}`),
        ],
      },
    ];
    expect(planScreenshots(phases)).toEqual([
      { id: id(2), caption: "Menu open", step: "2.1", stepTitle: "Screen capture" },
      { id: id(3), caption: "Phone", step: "2.1", stepTitle: "Screen capture" },
      { id: id(1), caption: "Before", step: "1.1", stepTitle: "Build the menu" },
      { id: id(4), caption: "Image", step: "2.2", stepTitle: "Docs" },
    ]);
  });

  it("finds none in a plan without images", () => {
    expect(planScreenshots([])).toEqual([]);
    expect(planScreenshots([{ steps: [step("Screen capture", "![x](https://example.com/a.png)")] }])).toEqual([]);
  });
});

describe("imageCaption", () => {
  it("tidies a file name and leaves a caption as written", () => {
    expect(imageCaption("cart_drawer--dark.WEBP")).toBe("Cart drawer dark");
    expect(imageCaption("menu.jpeg")).toBe("Menu");
    expect(imageCaption("the menu, open - dark")).toBe("the menu, open - dark");
    expect(imageCaption("image")).toBe("Image");
    expect(imageCaption("-.png")).toBe("Image");
  });
});

describe("isUiTask", () => {
  it("goes by the ui label", () => {
    expect(isUiTask({ labels: ["web", "UI"] })).toBe(true);
    expect(isUiTask({ labels: ["build"] })).toBe(false);
  });
});
