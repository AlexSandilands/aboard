import { describe, expect, it } from "vitest";
import { fromBoardOnScreen, isCortexPage } from "./boards.logic.ts";

describe("board pages", () => {
  it("knows a page of Cortex's from everything else", () => {
    const cortex = "https://cortex.example.com";
    for (const path of ["/?task=12", "/b/k3f9x2ab/settings", "/b/my-work/"]) {
      expect(isCortexPage(`${cortex}${path}`, cortex)).toBe(true);
      expect(isCortexPage(`${cortex}${path}`, null)).toBe(false);
    }
    expect(isCortexPage("https://elsewhere.example.com/b/k3f9x2ab/", cortex)).toBe(false);
    expect(isCortexPage("data:text/html,hi", cortex)).toBe(false);
    expect(isCortexPage("", cortex)).toBe(false);
    // A board server of an older version on this computer.
    expect(isCortexPage("http://127.0.0.1:4319/b/k3f9x2ab/", "http://127.0.0.1:4319")).toBe(true);
    expect(isCortexPage("http://127.0.0.1:4317/", "http://127.0.0.1:4319")).toBe(false);
  });
});

describe("messages over the bridge", () => {
  const cortexShown = { origin: "https://cortex.example.com", appPage: false };
  it("are taken from the top frame of the board on screen only", () => {
    expect(fromBoardOnScreen({ url: "https://cortex.example.com/b/k3f9x2ab/", topFrame: true }, cortexShown)).toBe(
      true,
    );
    // This computer's page, once Cortex is on screen; a frame inside the board; the app's own page.
    expect(fromBoardOnScreen({ url: "http://127.0.0.1:4317/", topFrame: true }, cortexShown)).toBe(false);
    expect(fromBoardOnScreen({ url: "https://cortex.example.com/", topFrame: false }, cortexShown)).toBe(false);
    expect(fromBoardOnScreen({ url: "about:srcdoc", topFrame: false }, cortexShown)).toBe(false);
    expect(
      fromBoardOnScreen({ url: "https://cortex.example.com/", topFrame: true }, { ...cortexShown, appPage: true }),
    ).toBe(false);
    expect(fromBoardOnScreen({ url: "data:text/html,x", topFrame: true }, cortexShown)).toBe(false);
    expect(fromBoardOnScreen({ url: null, topFrame: true }, cortexShown)).toBe(false);
    // A look-alike host.
    expect(fromBoardOnScreen({ url: "https://cortex.example.com.evil.example/", topFrame: true }, cortexShown)).toBe(
      false,
    );
  });
});
