import { describe, expect, it } from "vitest";
import { confirmsTrust } from "./fleet.logic";

describe("a machine's trust", () => {
  it("asks first only when raising to Full trust", () => {
    expect(confirmsTrust("ask", "full")).toBe(true);
    expect(confirmsTrust("trusted", "full")).toBe(true);
    expect(confirmsTrust("full", "full")).toBe(false);
    expect(confirmsTrust("ask", "trusted")).toBe(false);
    expect(confirmsTrust("full", "trusted")).toBe(false);
    expect(confirmsTrust("full", "ask")).toBe(false);
  });
});
