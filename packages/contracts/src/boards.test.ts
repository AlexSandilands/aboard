import { describe, expect, it } from "vitest";
import { boardAtAddress } from "./boards.ts";

describe("the address of a page", () => {
  it("is looked up by id first, then by name", () => {
    const boards = [
      { id: "aaaaaaaa", path: "/" },
      { id: "bbbbbbbb", path: "/b/personal/" },
      { id: "cccccccc", path: "/b/bbbbbbbb-2/" },
    ];
    expect(boardAtAddress(boards, "personal")?.id).toBe("bbbbbbbb");
    expect(boardAtAddress(boards, "bbbbbbbb")?.id).toBe("bbbbbbbb");
    expect(boardAtAddress(boards, "aaaaaaaa")?.id).toBe("aaaaaaaa");
    expect(boardAtAddress(boards, "main")).toBeNull();
  });
});
