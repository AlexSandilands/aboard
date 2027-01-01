import { describe, expect, it } from "vitest";
import { cancelIfClosed } from "./request.logic";

describe("cancelIfClosed", () => {
  // Cancel before the code arrived left it valid.
  it("cancels a code whose window was closed before it arrived", async () => {
    const cancelled: string[] = [];
    let open = true;
    const made = new Promise<{ id: string }>((resolve) => setTimeout(() => resolve({ id: "c1" }), 1));
    const pending = cancelIfClosed(
      made,
      () => open,
      async (id) => void cancelled.push(id),
    );
    open = false;
    await pending;
    expect(cancelled).toEqual(["c1"]);
  });
});
