import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { z } from "zod";

// An app that connects by signing in may name itself with the address of a metadata document instead of registering
// (ADR 0035, draft-ietf-oauth-client-id-metadata-document). Anyone can name any address, so it is fetched with care: https
// only, to the public internet only, checked once the name is resolved, with no redirects and small limits.

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 8 * 1024;
const CACHE_MS = 5 * 60 * 1000;
const MAX_CACHED = 100;
const MAX_URL = 512;

/** What a connecting app says of itself. Its name is its own word, which nothing checks. */
export interface ClientMetadata {
  clientId: string;
  name: string;
  redirectUris: string[];
}

/** Why an app can't connect, said to the owner on a page and never sent back to the app. */
export class ClientRefused extends Error {}

const Document = z.object({
  client_id: z.string(),
  client_name: z.string().optional(),
  redirect_uris: z.array(z.string().max(MAX_URL)).min(1).max(20),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

/** Whether a client id is a metadata document's address rather than a registration's. */
export const isMetadataUrl = (clientId: string): boolean => clientId.startsWith("https://");

/**
 * Whether `address` is on the public internet: not this computer, a private or carrier-grade network, link-local,
 * multicast or reserved. A metadata document is never fetched from anywhere else, where it could reach the host's own
 * services.
 */
export function isPublicAddress(address: string): boolean {
  const bare = address
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/%.*$/, "")
    .toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare)?.[1];
  const ip = mapped ?? bare;
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (isIP(ip) !== 6) return false;
  if (ip === "::" || ip === "::1") return false;
  // Unique local, link-local, multicast, and the ranges that carry IPv4 (NAT64, 6to4, Teredo) or documentation.
  return !/^(?:f[c-f]|ff|64:ff9b:|2002:|2001:0?:|2001:db8:)/.test(ip);
}

/** The address as a metadata document's id has to be: https, a path, and nothing that could make two of one. */
export function checkMetadataUrl(clientId: string): URL {
  if (clientId.length > MAX_URL || !URL.canParse(clientId)) throw new ClientRefused("Its client_id isn't an address.");
  const url = new URL(clientId);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname === "/" ||
    url.href !== clientId ||
    /\/\.\.?(?:\/|$)/.test(clientId)
  ) {
    throw new ClientRefused("Its client_id has to be a plain https address with a path.");
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (isIP(host) && !isPublicAddress(host)) throw new ClientRefused("Its client_id is on a private network.");
  return url;
}

/** Resolves a name to its addresses, refusing it if any of them isn't public: the one connected to might be. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true, family: options.family ?? 0 }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, "", 0);
    if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(new ClientRefused("Its client_id resolves to a private network."), "", 0);
    }
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
    const [first] = addresses;
    return callback(null, first!.address, first!.family);
  });
};

/** Gets the document over https, by the rules above. Swapped by tests. */
export type GetDocument = (url: URL) => Promise<string>;

export const getDocument: GetDocument = (url) =>
  new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: "GET", lookup: publicLookup, headers: { accept: "application/json" }, timeout: TIMEOUT_MS },
      (res) => {
        // A redirect could lead anywhere, so it is refused rather than followed.
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new ClientRefused(`Its client_id answered ${res.statusCode ?? "nothing"}.`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            req.destroy();
            reject(new ClientRefused("Its metadata document is too large."));
          } else chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new ClientRefused("Its metadata document took too long.")));
    req.on("error", reject);
    // The whole exchange, not only a quiet socket.
    setTimeout(() => req.destroy(new ClientRefused("Its metadata document took too long.")), TIMEOUT_MS).unref();
    req.end();
  });

/** What a document says, once it is shown to be one an app may connect with. */
export function readDocument(clientId: string, text: string): ClientMetadata {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ClientRefused("Its metadata document isn't JSON.");
  }
  const parsed = Document.safeParse(json);
  if (!parsed.success) throw new ClientRefused("Its metadata document has no redirect_uris.");
  const doc = parsed.data;
  if (doc.client_id !== clientId) throw new ClientRefused("Its metadata document names another client_id.");
  // A public client: the document is anyone's to read, so it can hold no secret.
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") {
    throw new ClientRefused(
      `Its metadata document asks for ${doc.token_endpoint_auth_method}, and only none is offered.`,
    );
  }
  if (doc.grant_types && !doc.grant_types.includes("authorization_code")) {
    throw new ClientRefused("Its metadata document doesn't use authorization codes.");
  }
  if (doc.response_types && !doc.response_types.includes("code")) {
    throw new ClientRefused("Its metadata document doesn't use authorization codes.");
  }
  const bad = doc.redirect_uris.find((uri) => !redirectUriAllowed(uri));
  if (bad !== undefined) throw new ClientRefused("Its metadata document has a redirect_uri that can't be used.");
  return {
    clientId,
    name: appName(doc.client_name, new URL(clientId).hostname),
    redirectUris: doc.redirect_uris,
  };
}

/** A name to show for an app: its own, cut short and on one line, or else where it lives. */
export function appName(given: string | undefined, fallback: string): string {
  const name = (given ?? "")
    .replace(/\p{Cc}|\p{Cf}/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return name || fallback;
}

/** Fetches app metadata documents, keeping each a few minutes and fetching one address once at a time. */
export function createClientMetadataReader(get: GetDocument = getDocument, now: () => number = Date.now) {
  const cache = new Map<string, { at: number; value: Promise<ClientMetadata> }>();
  return (clientId: string): Promise<ClientMetadata> => {
    const url = checkMetadataUrl(clientId);
    const kept = cache.get(clientId);
    if (kept && now() - kept.at < CACHE_MS) return kept.value;
    const value = get(url).then((text) => readDocument(clientId, text));
    // A failure isn't kept: the app may be fixed, and the owner tries again.
    value.catch(() => cache.delete(clientId));
    cache.delete(clientId);
    cache.set(clientId, { at: now(), value });
    while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
    return value;
  };
}
export type ClientMetadataReader = ReturnType<typeof createClientMetadataReader>;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
/** Schemes that run something or open a file rather than an app. */
const UNSAFE_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "vbscript:",
  "blob:",
  "about:",
  "ftp:",
  "ws:",
  "wss:",
]);

/**
 * Whether an app may be sent back to `uri`: https, http to this computer (a desktop app's own listener, RFC 8252), or an
 * app's own scheme. Never one with a fragment, where the code would be lost.
 */
export function redirectUriAllowed(uri: string): boolean {
  if (uri.length > MAX_URL || !URL.canParse(uri)) return false;
  const url = new URL(uri);
  if (url.hash || UNSAFE_SCHEMES.has(url.protocol)) return false;
  if (url.protocol === "https:") return url.hostname !== "";
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/**
 * Whether `given` is one of `registered`, character for character. Only a loopback address may differ, and only in its
 * port, which a desktop app picks when it starts (RFC 8252, 7.3).
 */
export function redirectMatches(registered: readonly string[], given: string): boolean {
  if (registered.includes(given)) return true;
  if (!URL.canParse(given)) return false;
  const url = new URL(given);
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return false;
  const withoutPort = (u: URL) => `${u.protocol}//${u.hostname}${u.pathname}${u.search}`;
  return registered.some(
    (uri) => URL.canParse(uri) && new URL(uri).protocol === "http:" && withoutPort(new URL(uri)) === withoutPort(url),
  );
}
