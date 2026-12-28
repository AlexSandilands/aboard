import { BOARDS_PATH, BRAND, SESSION_PATH } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { askCortex, checkCortexAddress, cortexSignedIn, readBoards, type ServerFetch } from "./boardServers.ts";

// Asking a Cortex what it is and what it holds, through the `fetch` the app gives (docs/features/desktop.md).

const ORIGIN = "https://cortex.example.com";

/** A server that answers each path as told, and fails for any other. */
function serverAnswering(answers: Record<string, () => Response | Promise<Response>>) {
  const asked: string[] = [];
  const fetch = vi.fn<ServerFetch>(async (url, init) => {
    asked.push(url);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const answer = answers[new URL(url).pathname];
    if (!answer) throw new Error(`No answer for ${url}`);
    return answer();
  });
  return { fetch, asked };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const health = (role?: string) => json({ ok: true, id: BRAND.id, version: "1.0.0", ...(role ? { role } : {}) });
const board = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Board ${id}`,
  color: 210,
  state: "open",
  error: null,
  isDefault: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
  archivedAt: null,
  taskCount: 3,
  folder: "/data",
  path: `/b/${id}/`,
  ...extra,
});

describe("checking an address the user typed", () => {
  it("keeps the origin of a Cortex that answers as one", async () => {
    const { fetch, asked } = serverAnswering({ "/api/health": () => health("cortex") });
    expect(await checkCortexAddress(`${ORIGIN}/`, fetch)).toEqual({ ok: true, url: ORIGIN });
    expect(asked).toEqual([`${ORIGIN}/api/health`]);
  });

  it("asks nothing of an address that can't be a Cortex's", async () => {
    const { fetch } = serverAnswering({});
    const checked = await checkCortexAddress("https://cortex.example.com/b/k3f9x2ab/", fetch);
    expect(checked.ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says what answered when it isn't a Cortex, and when nothing did", async () => {
    for (const [answer, says] of [
      [() => health("runner"), "machine that runs tasks"],
      [() => health(), "board on a computer"],
      [() => new Response("<html>"), "isn't a"],
      [
        () => Promise.reject(new Error("ECONNREFUSED")),
        "Nothing answered at https://cortex.example.com (ECONNREFUSED)",
      ],
    ] as const) {
      const checked = await checkCortexAddress(ORIGIN, serverAnswering({ "/api/health": answer }).fetch);
      expect(checked).toEqual({ ok: false, error: expect.stringContaining(says) });
    }
  });
});

describe("whether the app's session still opens Cortex", () => {
  it("is yes, no or unreachable by what the session path answers", async () => {
    const at = (answer: () => Response | Promise<Response>) =>
      cortexSignedIn(ORIGIN, serverAnswering({ [SESSION_PATH]: answer }).fetch);
    expect(await at(() => json({}))).toBe("yes");
    expect(await at(() => json({ error: "Sign in" }, 401))).toBe("no");
    expect(await at(() => json({ error: "Down" }, 502))).toBe("unreachable");
    expect(await at(() => Promise.reject(new Error("timed out")))).toBe("unreachable");
  });
});

describe("asking Cortex as the app starts", () => {
  const session = {
    device: {
      id: "d1",
      kind: "browser",
      name: "Laptop",
      createdAt: "2026-12-01T00:00:00.000Z",
      expiresAt: null,
      lastUsedAt: null,
    },
    owner: true,
  };
  const ask = async (answers: Parameters<typeof serverAnswering>[0]) => {
    const { fetch, asked } = serverAnswering(answers);
    return { said: await askCortex(ORIGIN, fetch, fetch), asked: asked.map((url) => new URL(url).pathname) };
  };

  it("takes one request when it is signed in", async () => {
    expect(await ask({ [SESSION_PATH]: () => json(session) })).toEqual({
      said: { state: "signed-in" },
      asked: [SESSION_PATH],
    });
  });

  it("is signed out only of a Cortex: another server's 401 says what is there instead", async () => {
    const refused = () => json({ error: "Sign in" }, 401);
    const at = (answer: () => Response) => ask({ [SESSION_PATH]: refused, "/api/health": answer });
    expect((await at(() => health("cortex"))).said).toEqual({ state: "signed-out" });
    expect((await at(() => health("runner"))).said).toEqual({
      state: "unreachable",
      error: expect.stringContaining("machine that runs tasks"),
    });
    expect((await at(() => new Response("<html>"))).said).toEqual({
      state: "unreachable",
      error: expect.stringContaining("isn't a"),
    });
  });

  it("is unreachable when nothing answers, asked once, or when another page does", async () => {
    expect(await ask({ [SESSION_PATH]: () => Promise.reject(new Error("ECONNREFUSED")) })).toEqual({
      said: { state: "unreachable", error: `Nothing answered at ${ORIGIN} (ECONNREFUSED).` },
      asked: [SESSION_PATH],
    });
    const page = () => new Response("<html>");
    expect((await ask({ [SESSION_PATH]: page, "/api/health": page })).said.state).toBe("unreachable");
    const down = () => json({ error: "Down" }, 502);
    expect((await ask({ [SESSION_PATH]: down, "/api/health": () => health("cortex") })).said).toEqual({
      state: "unreachable",
      error: null,
    });
  });

  it("goes on to the board of a Cortex whose answer it doesn't know", async () => {
    const answers = { [SESSION_PATH]: () => json({ who: "you" }), "/api/health": () => health("cortex") };
    expect((await ask(answers)).said).toEqual({ state: "signed-in" });
  });
});

describe("reading Cortex's boards", () => {
  it("lists them as the board's switcher does, with the one on screen though archived", async () => {
    const { fetch, asked } = serverAnswering({
      [BOARDS_PATH]: () =>
        json({
          boards: [board("aaaaaaaa", { isDefault: true }), board("bbbbbbbb", { state: "archived" })],
          current: "aaaaaaaa",
          canManage: true,
        }),
    });
    const list = await readBoards(ORIGIN, fetch, "bbbbbbbb");
    expect(asked).toEqual([`${ORIGIN}${BOARDS_PATH}`]);
    expect(list).toEqual({
      status: "ok",
      error: null,
      boards: [
        { id: "aaaaaaaa", name: "Board aaaaaaaa", color: 210, archived: false, isDefault: true },
        { id: "bbbbbbbb", name: "Board bbbbbbbb", color: 210, archived: true, isDefault: false },
      ],
    });
  });

  it("is signed out on a 401, and unreachable on any other answer that isn't a list", async () => {
    const at = (answer: () => Response | Promise<Response>) =>
      readBoards(ORIGIN, serverAnswering({ [BOARDS_PATH]: answer }).fetch, null);
    expect(await at(() => json({ error: "Sign in" }, 401))).toEqual({ status: "signed-out", boards: [], error: null });
    expect(await at(() => json({ error: "Down" }, 503))).toEqual({
      status: "unreachable",
      boards: [],
      error: "The server answered 503 for its boards.",
    });
    expect(await at(() => new Response("<html>"))).toMatchObject({ status: "unreachable", boards: [] });
    expect(await at(() => Promise.reject(new Error("offline")))).toEqual({
      status: "unreachable",
      boards: [],
      error: "offline",
    });
  });
});
