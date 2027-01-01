import { FIRST_RUN_FROM, OLD_BOARDS_FIRST_RUN_PATH } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { bringBody, openedByFirstRun } from "./boardFiles.logic";

describe("a first run's bring", () => {
  it("is asked for only by the address the desktop's first run opens", () => {
    const search = Object.fromEntries(new URL(`http://x/${OLD_BOARDS_FIRST_RUN_PATH}`).searchParams);
    expect(openedByFirstRun(search)).toBe(true);
    expect(openedByFirstRun({ from: FIRST_RUN_FROM, project: "p" })).toBe(true);
    expect(openedByFirstRun({})).toBe(false);
    expect(openedByFirstRun({ from: "somewhere-else" })).toBe(false);
  });

  it("sends replaceStarter only then, and an empty body otherwise", () => {
    expect(bringBody(true)).toEqual({ replaceStarter: true });
    expect(bringBody(false)).toEqual({});
  });
});
