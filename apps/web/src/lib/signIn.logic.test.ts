import { describe, expect, it } from "vitest";
import { needsSignIn, signInUrl } from "./signIn.logic";

describe("signInUrl", () => {
  it("comes back to the page it left, its task and scope included", () => {
    const url = new URL(
      signInUrl({ pathname: "/", search: "?task=42&project=a%2Cb", hash: "#x" }),
      "https://board.example",
    );
    expect(url.pathname).toBe("/auth");
    expect(url.searchParams.get("returnTo")).toBe("/?task=42&project=a%2Cb#x");
  });
});

describe("needsSignIn", () => {
  it("is for a 401 alone", () => {
    expect(needsSignIn(401)).toBe(true);
    expect(needsSignIn(403)).toBe(false);
    expect(needsSignIn(500)).toBe(false);
  });
});
