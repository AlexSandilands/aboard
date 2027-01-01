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

  it("ignores an answer to a sign-in it didn't start", async () => {
    const cortex = vi.fn<SignInDeps["fetch"]>(async () => Response.json(session));
    const { signIn, query } = await start(cortex);
    expect((await back(query.port!, { state: "someone-elses", code: "x" })).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${query.port}/favicon.ico`)).status).toBe(404);
    expect(cortex).not.toHaveBeenCalled();
    signIn.cancel();
    expect(await signIn.done).toEqual({ status: "cancelled" });
  });
});
