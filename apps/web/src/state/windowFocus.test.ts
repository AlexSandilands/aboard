import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { refetchOnFocus } from "./windowFocus";

describe("refetchOnFocus", () => {
  it("reads again what asks for it when the window gets the focus back, though it was never hidden", async () => {
    const target = new EventTarget();
    refetchOnFocus(target);
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, refetchOnWindowFocus: false } },
    });
    client.mount();
    const asks = vi.fn<() => Promise<string>>(async () => "status");
    const doesnt = vi.fn<() => Promise<string>>(async () => "board");
    const stops = [
      new QueryObserver(client, { queryKey: ["asks"], queryFn: asks, refetchOnWindowFocus: "always" }),
      new QueryObserver(client, { queryKey: ["doesnt"], queryFn: doesnt }),
    ].map((observer) => observer.subscribe(() => {}));
    try {
      const readTimes = (times: number) =>
        vi.waitFor(() => {
          expect(asks).toHaveBeenCalledTimes(times);
          expect(client.isFetching()).toBe(0);
        });
      await readTimes(1);
      target.dispatchEvent(new Event("focus"));
      await readTimes(2);
      target.dispatchEvent(new Event("visibilitychange"));
      await readTimes(3);
      expect(doesnt).toHaveBeenCalledTimes(1);
    } finally {
      for (const stop of stops) stop();
      client.unmount();
    }
  });
});
