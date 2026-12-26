import { createPublicKey, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import type { GithubAppStart } from "../integrations/git/githubApp.ts";
import type { FetchFn } from "../integrations/t3/t3.ts";

// GitHub's side of a GitHub App for tests (ADR 0034): the manifest conversion, installations, and tokens for one
// repository at a time, checked the way GitHub checks them. `graphql` answers what a test gives it, with the token's
// repository, so a test can see a call carried the right one.

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export interface FakeInstallation {
  id: number;
  account: string;
  /** The repositories (`name`, under `account`) it was installed on; null for all of them. */
  repositories: string[] | null;
  permissions?: Record<string, string>;
}

/** The PEM of a fresh 2048-bit RSA key, as GitHub hands one out. */
export const newAppKey = (): string =>
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();

const unescapeHtml = (text: string) =>
  text.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));

/** What the connect page's button posts to GitHub, read from its one form as a browser would. */
export async function connectForm(res: Response): Promise<GithubAppStart> {
  const html = await res.text();
  const read = (pattern: RegExp) => unescapeHtml(pattern.exec(html)?.[1] ?? "");
  return {
    action: read(/<form method="post" action="([^"]*)"/),
    manifest: read(/<input type="hidden" name="manifest" value="([^"]*)"/),
  };
}

/**
 * `api`: what answers the API itself once the token checks out (createFakeGithub's fetch, say); `onGraphql` answers
 * GraphQL without it.
 */
export function createFakeGithubApp(
  opts: { slug?: string; owner?: string; ownerType?: "User" | "Organization"; now?: () => number; api?: FetchFn } = {},
) {
  const api = opts.api ?? null;
  const now = opts.now ?? Date.now;
  const pem = newAppKey();
  const publicKey = createPublicKey(pem);
  const app = { id: 4242, slug: opts.slug ?? "board-cloud", owner: opts.owner ?? "kay" };
  /** Codes GitHub sent the browser back with, until traded. */
  const codes = new Set<string>();
  const installations: FakeInstallation[] = [];
  /** Tokens handed out: the repository each opens, and when it stops working. */
  const tokens = new Map<string, { repo: string; expiresAt: number; installation: number }>();
  const requests: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
  let graphql: (repo: string, body: { query: string; variables?: Record<string, unknown> }) => unknown = () => ({
    data: {},
  });

  /** Whether a JWT was signed with the app's key, is the app's, and hasn't run out. */
  const validJwt = (auth: string | null): boolean => {
    const token = auth?.replace(/^Bearer /i, "") ?? "";
    const [header, payload, signature] = token.split(".");
    if (!header || !payload || !signature) return false;
    const ok = createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature, "base64url");
    if (!ok) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string; exp: number };
    return claims.iss === String(app.id) && claims.exp * 1000 > now();
  };

  const installationOf = (owner: string, name: string) =>
    installations.find(
      (i) => i.account.toLowerCase() === owner && (i.repositories === null || i.repositories.includes(name)),
    );

  const fetch: FetchFn = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers).get("authorization");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    requests.push({ method, path: url.pathname, auth, body });
    const path = url.pathname;

    let m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path);
    if (m && method === "POST") {
      if (!codes.delete(m[1]!)) return json({ message: "Not Found" }, 404);
      return json(
        {
          id: app.id,
          slug: app.slug,
          name: "Board Cloud",
          owner: { login: app.owner },
          html_url: `https://github.com/apps/${app.slug}`,
          pem,
          client_secret: "not-used",
          webhook_secret: null,
        },
        201,
      );
    }
    if (path === "/app" && method === "GET") {
      if (!validJwt(auth)) return json({ message: "Bad credentials" }, 401);
      return json({ id: app.id, slug: app.slug, owner: { login: app.owner, type: opts.ownerType ?? "User" } });
    }
    if (path === "/app/installations" && method === "GET") {
      if (!validJwt(auth)) return json({ message: "Bad credentials" }, 401);
      return json(
        installations.map((i) => ({
          id: i.id,
          account: { login: i.account },
          repository_selection: i.repositories === null ? "all" : "selected",
          html_url: `https://github.com/settings/installations/${i.id}`,
        })),
      );
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
    if (m && method === "GET") {
      if (!validJwt(auth)) return json({ message: "Bad credentials" }, 401);
      const found = installationOf(m[1]!, m[2]!);
      return found
        ? json({ id: found.id, account: { login: found.account }, repository_selection: "selected" })
        : json({ message: "Not Found" }, 404);
    }
    m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (m && method === "POST") {
      if (!validJwt(auth)) return json({ message: "Bad credentials" }, 401);
      const installation = installations.find((i) => i.id === Number(m[1]));
      if (!installation) return json({ message: "Not Found" }, 404);
      const names = (body as { repositories?: string[] } | null)?.repositories ?? [];
      if (names.length !== 1) return json({ message: "Expected one repository" }, 422);
      const name = names[0]!;
      if (installation.repositories !== null && !installation.repositories.includes(name)) {
        return json({ message: "There is at least one repository that does not exist or is not accessible" }, 422);
      }
      const token = `ghs_${randomBytes(12).toString("hex")}`;
      const expiresAt = now() + 60 * 60_000;
      tokens.set(token, {
        repo: `${installation.account.toLowerCase()}/${name}`,
        expiresAt,
        installation: installation.id,
      });
      return json(
        {
          token,
          expires_at: new Date(expiresAt).toISOString(),
          permissions: installation.permissions ?? { contents: "write", pull_requests: "write", metadata: "read" },
        },
        201,
      );
    }
    // The API itself, with an installation token: it opens its one repository and no other.
    const token = tokens.get(auth?.replace(/^bearer /i, "") ?? "");
    if (token || path === "/graphql" || path.startsWith("/repos/")) {
      const live = token && token.expiresAt > now() && installations.some((i) => i.id === token.installation);
      if (!live) return json({ message: "Bad credentials" }, 401);
      const rest = /^\/repos\/([^/]+)\/([^/]+)\//.exec(path);
      if (rest && `${rest[1]}/${rest[2]}`.toLowerCase() !== token.repo) return json({ message: "Not Found" }, 404);
      if (path === "/graphql") {
        const request = body as { query: string; variables?: Record<string, unknown> };
        const vars = request.variables ?? {};
        const asked =
          typeof vars.owner === "string" && typeof vars.name === "string" ? `${vars.owner}/${vars.name}` : null;
        if (asked && asked.toLowerCase() !== token.repo) {
          return json({ data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Not found" }] });
        }
        if (!api) return json(graphql(token.repo, request));
      }
      if (api) return api(input, init);
    }
    return json({ message: `fake GitHub has no ${method} ${path}` }, 404);
  };

  return {
    app,
    pem,
    fetch,
    requests,
    tokens,
    installations,
    /** GitHub made the app, and sends the browser back with this code. */
    issueCode(): string {
      const code = randomBytes(10).toString("hex");
      codes.add(code);
      return code;
    },
    install(installation: FakeInstallation) {
      installations.push(installation);
    },
    uninstall(id: number) {
      installations.splice(
        installations.findIndex((i) => i.id === id),
        1,
      );
    },
    onGraphql(fn: typeof graphql) {
      graphql = fn;
    },
  };
}
