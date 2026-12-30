import { describe, expect, it } from "vitest";

import {
  changedThemePaintKinds,
  themeRoleFromClasses,
  themeRoleFromUtilityClass,
  type ThemePaintSnapshot,
} from "./themeInspector";

const WHITE_PAINT: ThemePaintSnapshot = {
  background: "rgb(255, 255, 255)\nnone",
  border: "rgb(255, 255, 255)\nnone",
  foreground: "rgb(255, 255, 255)\nnone",
};

describe("changedThemePaintKinds", () => {
  it("reports only paint that changed with the probed token", () => {
    expect(
      changedThemePaintKinds(WHITE_PAINT, {
        ...WHITE_PAINT,
        background: "rgb(1, 254, 167)\nnone",
        foreground: "rgb(1, 254, 167)\nnone",
      }),
    ).toEqual(["background", "foreground"]);
  });
});

describe("themeRoleFromUtilityClass", () => {
  it("maps semantic utilities to their actual palette role", () => {
    expect(themeRoleFromUtilityClass("text-foreground", "foreground")).toBe("text");
    expect(themeRoleFromUtilityClass("text-muted-foreground", "foreground")).toBe("mutedForeground");
    expect(themeRoleFromUtilityClass("bg-primary/90", "background")).toBe("messageAction");
    expect(themeRoleFromUtilityClass("ring-ring", "border")).toBe("focus");
  });

  it("does not infer hardcoded or potentially inactive colors", () => {
    expect(themeRoleFromUtilityClass("bg-white", "background")).toBeNull();
    expect(themeRoleFromUtilityClass("hover:bg-accent", "background")).toBeNull();
  });
});

describe("themeRoleFromClasses", () => {
  it("knows the faint utilities a card and quiet text are drawn with", () => {
    expect(themeRoleFromClasses(["rounded-xl", "bg-card-faint-40"], "light")).toBe("surface");
    expect(themeRoleFromClasses(["text-xs", "text-faint-70"], "light")).toBe("mutedForeground");
    expect(themeRoleFromClasses(["text-sidebar-faint-60"], "light")).toBe("sidebarMutedForeground");
    expect(themeRoleFromClasses(["text-label-faint-90"], "dark")).toBe("secondaryLabel");
  });

  it("takes the class of the appearance shown over the plain one", () => {
    const field = ["bg-background", "light:bg-card", "dark:bg-input/32"];
    expect(themeRoleFromClasses(field, "light")).toBe("surface");
    expect(themeRoleFromClasses(field, "dark")).toBe("input");
    expect(themeRoleFromClasses(["text-primary", "light:text-update-foreground"], "light")).toBe("updateForeground");
  });

  it("reads a mixed colour as the first one in it", () => {
    const picked = ["bg-primary/14", "light:bg-[color-mix(in_srgb,var(--accent)_75%,var(--card))]"];
    expect(themeRoleFromClasses(picked, "light")).toBe("accentSurface");
  });

  it("leaves out states that may not hold", () => {
    expect(themeRoleFromClasses(["hover:bg-accent", "light:hover:bg-accent", "bg-white"], "light")).toBeNull();
  });
});
