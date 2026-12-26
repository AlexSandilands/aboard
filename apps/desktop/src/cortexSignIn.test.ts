import { createHash } from "node:crypto";
import { APP_SIGN_IN_PATH, APP_SIGN_IN_TOKEN_PATH } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { signInThroughBrowser, type SignInDeps } from "./cortexSignIn.ts";

const CORTEX = "https://cortex.example.com";
const session = {
  cookie: { name: "__Host-aboard-session", value: "token.signature", expiresAt: "2027-03-15T00:00:00.000Z" },
  device: { id: "d1", name: "Aboard app on bridge" },
};

/** Starts a sign-in whose browser is this test: returns the query Cortex was opened with. */
async function start(cortex: SignInDeps["fetch"], waitMs?: number, appName = "Aboard") {
  let opened = "";
  const signIn = await signInThroughBrowser({
    cortexUrl: CORTEX,
    computer: "bridge",
    runner: "3f0e",
    appName,
    openBrowser: (url) => (opened = url),
    fetch: cortex,
    ...(waitMs ? { waitMs } : {}),
  });
  const url = new URL(opened);
  return { signIn, url, query: Object.fromEntries(url.searchParams) };
}

/** What the browser does once Cortex sends it back. */
const back = (port: string, params: Record<string, string>) =>
  fetch(`http://127.0.0.1:${port}/?${new URLSearchParams(params).toString()}`);

describe("signing in through the browser", () => {
  it("opens Cortex's question with the secret's hash, then trades the code it is brought with the secret", async () => {
    const cortex = vi.fn<SignInDeps["fetch"]>(async () => Response.json(session));
    const { signIn, url, query } = await start(cortex);
    expect(url.origin + url.pathname).toBe(`${CORTEX}${APP_SIGN_IN_PATH}`);
    expect(query).toMatchObject({ computer: "bridge", runner: "3f0e" });
    expect(Number(query.port)).toBeGreaterThan(0);

    const page = await back(query.port!, { state: query.state!, code: "the-code" });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("<h1>Signed in</h1>");
    expect(html).toContain('<svg class="cortex"');
    expect(html).not.toContain("<script");
    expect(page.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(await signIn.done).toEqual({ status: "signed-in", session });

    const [to, init] = cortex.mock.calls[0]!;
    expect(to).toBe(`${CORTEX}${APP_SIGN_IN_TOKEN_PATH}`);
    const { code, secret } = JSON.parse(init?.body as string) as { code: string; secret: string };
    expect(code).toBe("the-code");
    expect(createHash("sha256").update(secret).digest("base64url")).toBe(query.challenge);
    // The secret was never in the link.
    expect(url.href).not.toContain(secret);
  });

  it("lets the page get there whole before it closes the connection", async () => {
    // More than any system takes in one go.
    const appName = "Aboard".repeat(1_000_000);
    const { signIn, query } = await start(async () => Response.json(session), undefined, appName);
    const page = await back(query.port!, { state: query.state!, code: "the-code" });
    expect(await signIn.done).toEqual({ status: "signed-in", session });
    expect((await page.text()).endsWith("</html>")).toBe(true);
    // And then nothing listens any more.
    await vi.waitFor(() => expect(back(query.port!, { state: query.state! })).rejects.toThrow("fetch failed"));
  });

  it("trades the code once when the browser answers twice at once", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const cortex = vi.fn<SignInDeps["fetch"]>(async () => {
      await held;
      return Response.json(session);
    });
    const { signIn, query } = await start(cortex);
    const first = back(query.port!, { state: query.state!, code: "the-code" });
    await vi.waitFor(() => expect(cortex).toHaveBeenCalledTimes(1));
    const second = await back(query.port!, { state: query.state!, code: "the-code" });
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    expect(await signIn.done).toEqual({ status: "signed-in", session });
    expect(cortex).toHaveBeenCalledTimes(1);
  });

  it("ignores an answer to a sign-in it didn't start", async () => {
    const cortex = vi.fn<SignInDeps["fetch"]>(async () => Response.json(session));
    const { signIn, query } = await start(cortex);
    expect((await back(query.port!, { state: "someone-elses", code: "x" })).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${query.port}/favicon.ico`)).status).toBe(404);
    expect(cortex).not.toHaveBeenCalled();
    signIn.cancel();
    expect(await signIn.done).toEqual({ status: "cancelled" });
  });

  it("says the owner cancelled in the browser", async () => {
    const { signIn, query } = await start(async () => Response.json(session));
    await back(query.port!, { state: query.state!, error: "cancelled" });
    expect(await signIn.done).toEqual({ status: "cancelled" });
  });

  it("says why Cortex refused the code", async () => {
    const { signIn, query } = await start(async () =>
      Response.json({ error: "That code is used, expired or not this app's." }, { status: 400 }),
    );
    expect((await back(query.port!, { state: query.state!, code: "old" })).status).toBe(502);
    expect(await signIn.done).toEqual({ status: "failed", error: "That code is used, expired or not this app's." });
  });

  it("gives up when the browser doesn't answer in time, and stops listening", async () => {
    const { signIn, query } = await start(async () => Response.json(session), 50);
    expect(await signIn.done).toEqual({ status: "expired" });
    await expect(back(query.port!, { state: query.state!, code: "late" })).rejects.toThrow("fetch failed");
  });
});
