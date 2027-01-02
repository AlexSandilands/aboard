import { BRAND, SESSION_PATH } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { askCortex, type ServerFetch } from "./boardServers.ts";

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
    expect((await at(() => json({ ok: false, id: BRAND.id, updating: true }))).said).toEqual({
      state: "unreachable",
      error: expect.stringContaining("being updated"),
    });
    expect((await at(() => new Response("<html>"))).said).toEqual({
      state: "unreachable",
      error: expect.stringContaining("isn't a"),
    });
  });
});
