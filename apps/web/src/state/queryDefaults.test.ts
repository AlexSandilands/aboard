import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryDefaults } from "./queryDefaults";

afterEach(() => onlineManager.setOnline(true));

describe("queryDefaults", () => {
  it("reads without a network, and again what failed once it is back, but not what it has", async () => {
    const client = new QueryClient({
      defaultOptions: { ...queryDefaults, queries: { ...queryDefaults.queries, retry: false } },
    });
    // Mounted, it hears that the network is back.
    client.mount();
    onlineManager.setOnline(false);
    const local = vi.fn<() => Promise<string>>(async () => "board");
    const remote = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("unreachable"))
      .mockResolvedValue("ok");
    const has = new QueryObserver(client, { queryKey: ["has"], queryFn: local });
    const failed = new QueryObserver(client, { queryKey: ["failed"], queryFn: remote });
    const stops = [has.subscribe(() => {}), failed.subscribe(() => {})];
    try {
      await vi.waitFor(() => expect(has.getCurrentResult().data).toBe("board"));
      await vi.waitFor(() => expect(failed.getCurrentResult().status).toBe("error"));
      onlineManager.setOnline(true);
      await vi.waitFor(() => expect(failed.getCurrentResult().data).toBe("ok"));
      expect(local).toHaveBeenCalledTimes(1);
    } finally {
      for (const stop of stops) stop();
      client.unmount();
    }
  });
});
