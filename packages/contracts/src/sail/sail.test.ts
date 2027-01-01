import { describe, expect, it } from "vitest";
import { describeInherited, resolveSail } from "./sail.ts";

type Mode = "inherit" | "on" | "preview" | "off";
const board = (mode: Mode, config = {}) => ({ scopeKind: "board" as const, mode, config });
const project = (mode: Mode, config = {}) => ({ scopeKind: "project" as const, mode, config });
const epic = (mode: Mode, config = {}) => ({ scopeKind: "epic" as const, mode, config });

describe("resolveSail", () => {
  it("is off by default", () => {
    expect(resolveSail([])).toEqual({ enabled: false, preview: false, source: "default", config: {} });
    expect(resolveSail([undefined, null])).toEqual({
      enabled: false,
      preview: false,
      source: "default",
      config: {},
    });
    expect(resolveSail([board("inherit"), project("inherit")])).toMatchObject({
      enabled: false,
      source: "default",
    });
  });

  it("lets the most specific scope that isn't inherit win", () => {
    expect(resolveSail([board("on"), undefined])).toMatchObject({ enabled: true, source: "board" });
    expect(resolveSail([board("on"), project("inherit")])).toMatchObject({ enabled: true, source: "board" });
    expect(resolveSail([board("on"), project("off")])).toMatchObject({ enabled: false, source: "project" });
    expect(resolveSail([board("off"), project("on")])).toMatchObject({ enabled: true, source: "project" });
    expect(resolveSail([undefined, project("on")])).toMatchObject({ enabled: true, source: "project" });
  });

  it("resolves Preview as enabled with preview set, at whichever scope wins", () => {
    expect(resolveSail([board("preview")])).toEqual({ enabled: true, preview: true, source: "board", config: {} });
    expect(resolveSail([board("preview"), project("on")])).toMatchObject({ enabled: true, preview: false });
    expect(resolveSail([board("on"), project("preview")])).toMatchObject({
      enabled: true,
      preview: true,
      source: "project",
    });
    expect(resolveSail([board("on"), project("inherit"), epic("preview")])).toMatchObject({
      preview: true,
      source: "epic",
    });
    expect(resolveSail([board("preview"), project("off")])).toMatchObject({ enabled: false, preview: false });
    expect(describeInherited({ enabled: true, preview: true, source: "board" })).toBe("Inherit (Preview from board)");
  });
});
