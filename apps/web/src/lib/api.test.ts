import { BOARDS_PATH } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// An address without a board: the server answers there for its default board, which archiving this one changes. Every
// request the page sends, reads, writes, uploads and the event stream alike, must name the board the page opened on.

const fetched = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const list = (current: string) => ({ boards: [], current, canManage: true });

const load = async () => {
  vi.resetModules();
  vi.stubGlobal("location", { pathname: "/settings/server", origin: "http://127.0.0.1:4317" });
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("fetch", fetched);
  return import("./api");
};
const urls = () => fetched.mock.calls.map(([url]) => url as string);

describe("requests from an address without a board", () => {
  beforeEach(() => fetched.mockReset());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("wait for the server to say which board the page is on, and ask it once", async () => {
    const { api, apiBytes, uploadAttachment } = await load();
    let answer!: (res: Response) => void;
    fetched.mockImplementation((url) =>
      url === BOARDS_PATH
        ? new Promise<Response>((resolve) => (answer = resolve))
        : Promise.resolve(json({ ok: true })),
    );
    const sent = Promise.all([
      api("/api/settings"),
      api("/api/settings", { method: "PATCH", body: { githubPolling: false } }),
      apiBytes("/api/board-files/upload/1", new Blob(["x"])),
      uploadAttachment(new Blob(["x"], { type: "image/png" }), "a.png", null),
    ]);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    // Nothing goes out before the answer: it would be about the server's default board.
    expect(urls()).toEqual([BOARDS_PATH]);
    answer(json(list("main")));
    await sent;
    expect(urls()).toEqual([
      BOARDS_PATH,
      "/b/main/api/settings",
      "/b/main/api/settings",
      "/b/main/api/board-files/upload/1",
      "/b/main/api/attachments?filename=a.png",
    ]);
  });

  it("fail while the server can't say, and ask again on the next", async () => {
    const { api, boardReady } = await load();
    fetched.mockResolvedValueOnce(json({ error: { code: "INTERNAL", message: "down" } }, 503));
    await expect(api("/api/settings", { method: "PATCH", body: {} })).rejects.toThrow("down");
    expect(urls()).toEqual([BOARDS_PATH]);
    fetched.mockResolvedValueOnce(json(list("main"))).mockResolvedValueOnce(json({}));
    await api("/api/settings", { method: "PATCH", body: {} });
    expect(urls().slice(1)).toEqual([BOARDS_PATH, "/b/main/api/settings"]);
    await boardReady();
    expect(fetched).toHaveBeenCalledTimes(3);
  });

  it("include the board list itself, which needs no board to answer", async () => {
    const { api } = await load();
    fetched.mockResolvedValueOnce(json(list("main")));
    await api(BOARDS_PATH);
    expect(urls()).toEqual([BOARDS_PATH]);
  });
});
