import { pausesSail, type BoardFilesView, type BroughtBoards, type OldBoardsView } from "@repo/contracts";
import { focusManager, MutationObserver, onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oldBoardsState } from "~/components/settings/boards/boardFiles.logic";
import { EVENT_REFETCHES } from "./liveSync.logic";
import { bringingSailQuery, bringOldBoards, oldBoardsQuery, readNow, sailNow } from "./boardFiles";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn<(path: string, options?: { method?: string }) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

const offline = new Error("offline");
let client: QueryClient;
beforeEach(() => {
  api.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});

afterEach(() => {
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
});

describe("bringing the old boards in", () => {
  const view = {
    found: true,
    report: { refusal: null, boards: [{ name: "Main" }], unreadable: [] },
    brought: null,
    removed: false,
    warnings: [],
  } as unknown as OldBoardsView;
  const brought = {
    boards: [],
    machines: [],
    worktrees: [],
    backups: [],
    at: "2026-12-10T12:00:00.000Z",
  } satisfies BroughtBoards;

  it("goes on to what is left when the folder can't be read after it, and holds its removal until it is", async () => {
    api.mockResolvedValueOnce(view);
    const read = new QueryObserver(client, oldBoardsQuery);
    const stop = read.subscribe(() => {});
    await vi.waitFor(() => expect(oldBoardsState(read.getCurrentResult())).toBe("ready"));

    api.mockImplementation((_path, options) =>
      options?.method === "POST" ? Promise.resolve(brought) : Promise.reject(offline),
    );
    await new MutationObserver(client, bringOldBoards(client, false)).mutate();
    expect(read.getCurrentResult().error).toBe(offline);
    expect(oldBoardsState(read.getCurrentResult())).toBe("brought");
    expect(readNow(read.getCurrentResult())).toBe(false);

    api.mockResolvedValue({ ...view, brought, warnings: ["Side was deleted here"] });
    await read.refetch();
    expect(readNow(read.getCurrentResult())).toBe(true);
    stop();
  });

  it("still offers them when it failed", async () => {
    client.setQueryData(oldBoardsQuery.queryKey, view);
    api.mockRejectedValue(offline);
    await expect(new MutationObserver(client, bringOldBoards(client, false)).mutate()).rejects.toBe(offline);
    expect(client.getQueryData(oldBoardsQuery.queryKey)).toEqual(view);
  });
});

describe("what adding boards does to Sail", () => {
  it("isn't taken from the last time the window was open, while it is asked again or when that fails", async () => {
    const answers = (sail: BoardFilesView["sail"]) => api.mockResolvedValueOnce({ sail });
    const open = () => {
      const read = new QueryObserver(client, bringingSailQuery);
      const close = read.subscribe(() => {});
      const settled = () => vi.waitFor(() => expect(read.getCurrentResult().isFetching).toBe(false));
      return { sail: () => sailNow(read.getCurrentResult()), settled, close };
    };
    answers("off");
    const first = open();
    await first.settled();
    expect(first.sail()).toBe("off");
    first.close();

    // Switched on meanwhile: the old answer would leave the pause out.
    answers("on");
    const second = open();
    expect(second.sail()).toBeUndefined();
    expect(pausesSail(second.sail(), [{ sail: false }])).toBe(true);
    await second.settled();
    expect(second.sail()).toBe("on");
    second.close();

    api.mockRejectedValueOnce(offline);
    const third = open();
    await third.settled();
    expect(third.sail()).toBeUndefined();
    third.close();
  });

  it("is asked without a network too, as the server may be this computer's", async () => {
    client.setQueryData(bringingSailQuery.queryKey, { sail: "off" });
    onlineManager.setOnline(false);
    api.mockResolvedValueOnce({ sail: "on" });
    const read = new QueryObserver(client, bringingSailQuery);
    const close = read.subscribe(() => {});
    expect(sailNow(read.getCurrentResult())).toBeUndefined();
    await vi.waitFor(() => expect(sailNow(read.getCurrentResult())).toBe("on"));
    close();
  });

  it("isn't known while a retry waits for the page to be in front again", async () => {
    client.setQueryData(bringingSailQuery.queryKey, { sail: "off" });
    // Mounted, it hears that the page is in front again.
    client.mount();
    focusManager.setFocused(false);
    api.mockRejectedValueOnce(offline).mockResolvedValueOnce({ sail: "on" });
    const read = new QueryObserver(client, { ...bringingSailQuery, retry: 1, retryDelay: 0 });
    const close = read.subscribe(() => {});
    await vi.waitFor(() => expect(read.getCurrentResult().fetchStatus).toBe("paused"));
    expect(read.getCurrentResult()).toMatchObject({ isFetching: false, error: null, data: { sail: "off" } });
    expect(sailNow(read.getCurrentResult())).toBeUndefined();
    focusManager.setFocused(true);
    await vi.waitFor(() => expect(sailNow(read.getCurrentResult())).toBe("on"));
    close();
    client.unmount();
  });

  it("follows a change made elsewhere while the window is open, and stays as it was while it adds them", async () => {
    // Switched on in another tab, then in a board this page hears nothing from.
    const changes: (() => unknown)[] = [
      () => Promise.all(EVENT_REFETCHES["sail.changed"]!.map((queryKey) => client.invalidateQueries({ queryKey }))),
      () => focusManager.setFocused(true),
    ];
    client.mount();
    for (const change of changes) {
      client.clear();
      focusManager.setFocused(false);
      api.mockResolvedValueOnce({ sail: "off" });
      const read = new QueryObserver(client, bringingSailQuery);
      const close = read.subscribe(() => {});
      await vi.waitFor(() => expect(sailNow(read.getCurrentResult())).toBe("off"));
      api.mockResolvedValueOnce({ sail: "on" });
      void change();
      await vi.waitFor(() => expect(sailNow(read.getCurrentResult())).toBe("on"));

      // Adding them pauses it, which mustn't take the warning away meanwhile.
      read.setOptions({ ...bringingSailQuery, enabled: false });
      api.mockResolvedValue({ sail: "paused" });
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await client.invalidateQueries({ queryKey: bringingSailQuery.queryKey });
      expect(sailNow(read.getCurrentResult())).toBe("on");
      close();
      api.mockReset();
    }
    client.unmount();
  });
});
