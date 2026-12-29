import { BOARDS_PATH } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// An address without a board: the server answers there for its default board, which archiving this one changes. Every
// request the page sends, reads, writes, uploads and the event stream alike, must name the board the page opened on.

const fetched = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const list = (current: string) => ({ boards: [], current, canManage: true });

const load = async (pathname = "/settings/cortex") => {
  vi.resetModules();
  vi.stubGlobal("location", { pathname, origin: "http://127.0.0.1:4317" });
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

  it("share one question with the board list the page reads, which needs no board to answer", async () => {
    const { api } = await load();
    fetched.mockImplementation((url) => Promise.resolve(json(url === BOARDS_PATH ? list("main") : { ok: true })));
    // As a page opens: the board list and the board's own reads, side by side.
    await Promise.all([api(BOARDS_PATH), api("/api/settings"), api(BOARDS_PATH)]);
    expect(urls()).toEqual([BOARDS_PATH, "/b/main/api/settings"]);
  });

  it("make a new board only once the page knows its own", async () => {
    const { api } = await load();
    fetched.mockImplementation((url) => Promise.resolve(json(url === BOARDS_PATH ? list("main") : { ok: true })));
    await api(BOARDS_PATH, { body: { name: "Side", color: 3 } });
    expect(fetched.mock.calls.map(([url, init]) => `${init?.method} ${url as string}`)).toEqual([
      `GET ${BOARDS_PATH}`,
      "POST /b/main/api/boards",
    ]);
  });
});

describe("requests from an address that is no board's", () => {
  beforeEach(() => fetched.mockReset());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("ask the server itself for its boards, as nothing answers under a name, and anything else of no board", async () => {
    const { api } = await load("/b/gone/stats");
    const main = { id: "mainmain", path: "/" };
    fetched.mockImplementation(async () => json({ ...list("mainmain"), boards: [main] }));
    await api(BOARDS_PATH);
    await api(BOARDS_PATH);
    await api("/api/board");
    expect(urls()).toEqual([BOARDS_PATH, BOARDS_PATH, "/b/gone/api/board"]);
  });
});
