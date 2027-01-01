import { describe, expect, it } from "vitest";
import { planInputFromOutline } from "./plan.logic";

describe("planInputFromOutline", () => {
  it("keeps ids, drops blank steps and empty phases", () => {
    expect(
      planInputFromOutline([
        {
          key: "1",
          id: "p1",
          title: " Build ",
          steps: [
            { key: "2", id: "s1", title: "One" },
            { key: "3", title: "  " },
          ],
        },
        { key: "4", title: "Empty", steps: [{ key: "5", title: "" }] },
      ]),
    ).toEqual({ phases: [{ id: "p1", title: "Build", steps: [{ id: "s1", title: "One" }] }] });
  });

  it("sends status only for new steps so live progress is never overwritten", () => {
    expect(
      planInputFromOutline([
        {
          key: "1",
          title: "A",
          steps: [
            { key: "2", id: "s1", title: "Kept", status: "done" },
            { key: "3", title: "Pasted", status: "done" },
          ],
        },
      ]),
    ).toEqual({
      phases: [
        {
          title: "A",
          steps: [
            { id: "s1", title: "Kept" },
            { title: "Pasted", status: "done" },
          ],
        },
      ],
    });
  });
});
