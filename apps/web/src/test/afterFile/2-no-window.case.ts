import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { hasWindow } from "./greeter";

it("gets modules loaded without one", () => {
  expect(hasWindow).toBe(false);
});

it("gets a query cache that keeps what nothing uses", () => {
  const client = new QueryClient();
  client.setQueryData(["unused"], true);
  expect(client.getQueryCache().find({ queryKey: ["unused"] })?.gcTime).toBe(Infinity);
});
