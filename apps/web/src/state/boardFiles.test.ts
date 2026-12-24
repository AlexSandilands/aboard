import type { BoardFilesView, BroughtBoards, OldBoardsView } from "@repo/contracts";
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { oldBoardsState, pausesSail } from "~/components/settings/boards/boardFiles.logic";
import { currentAnswer } from "~/lib/request.logic";
import { bringingSailQuery, bringOldBoards, oldBoardsQuery, sailNow } from "./boardFiles";

const api = vi.hoisted(() => vi.fn<(path: string, options?: { method?: string }) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

const offline = new Error("offline");
let client: QueryClient;
beforeEach(() => {
  api.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});

describe("bringing the old boards in", () => {
  const view = {
    found: true,
    report: { refusal: null, boards: [{ name: "Main" }], unreadable: [] },
    brought: null,
    removed: false,
    warnings: [],
  } as unknown as OldBoardsView;
  const brought = { boards: [], machines: [], worktrees: [], at: "2026-12-10T12:00:00.000Z" } satisfies BroughtBoards;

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
    expect(currentAnswer(read.getCurrentResult())).toBe(false);

    api.mockResolvedValue({ ...view, brought, warnings: ["Side was deleted here"] });
    await read.refetch();
    expect(currentAnswer(read.getCurrentResult())).toBe(true);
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
});
