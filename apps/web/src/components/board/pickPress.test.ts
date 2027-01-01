import type { MouseEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clickProject } from "~/components/sidebar/projects.logic";
import { isTapClick } from "./pickPress";

const click = (nativeEvent: { pointerType?: string; detail: number }) =>
  ({ nativeEvent }) as unknown as Pick<MouseEvent, "nativeEvent">;
const device = (pointer: "coarse" | "fine") =>
  vi.stubGlobal("window", { matchMedia: () => ({ matches: pointer === "coarse" }) });

/** The projects shown after a click on B in the sidebar's rail while A is shown. */
const afterClickOnB = (nativeEvent: { pointerType?: string; detail: number }) =>
  clickProject(
    "b",
    ["a"],
    { ctrlKey: false, metaKey: false, altKey: false, touch: isTapClick(click(nativeEvent)) },
    true,
  ).scope;

describe("a click on a project in the rail", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("adds the project by touch, also where clicks don't say what made them", () => {
    device("coarse");
    expect(afterClickOnB({ pointerType: "touch", detail: 1 })).toEqual(["a", "b"]);
    expect(afterClickOnB({ detail: 1 })).toEqual(["a", "b"]);
  });

  it("shows the project alone by mouse and keyboard", () => {
    device("coarse");
    expect(afterClickOnB({ pointerType: "mouse", detail: 1 })).toEqual(["b"]);
    expect(afterClickOnB({ detail: 0 })).toEqual(["b"]);
    device("fine");
    expect(afterClickOnB({ detail: 1 })).toEqual(["b"]);
  });
});
