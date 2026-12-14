import { createHash, createHmac } from "node:crypto";
import type { BucketConfig } from "../../bucketConfig.ts";

// The four calls the images need of an S3-compatible store (docs/features/attachments.md#in-a-cloud-servers-bucket),
// signed with AWS Signature Version 4. Written out rather than taken from AWS's SDK, which is many times the size of the
// server's own code.

/** One file in the bucket. */
export interface BucketObject {
  key: string;
  lastModified: string;
}

export interface BucketStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** The file's bytes, or null when the bucket has none of that name. */
  get(key: string): Promise<Uint8Array | null>;
  /** Deletes the file; one that isn't there is no error. */
  delete(key: string): Promise<void>;
  /** Every file whose name starts with `prefix`, by name. */
  list(prefix: string): Promise<BucketObject[]>;
}

/** What the store refused, in its own words. `code` is S3's, such as `SignatureDoesNotMatch`. */
export class BucketError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = "BucketError";
  }
}

const TIMEOUT_MS = 60_000;
/** What a store that has no regions takes, and AWS's own default. */
const DEFAULT_REGION = "us-east-1";

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** As the signature wants it: everything but letters, digits and `-._~`. `encodeURIComponent` leaves five more. */
const encode = (text: string) =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decodeXml = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex: string, dec: string, name: string) =>
    hex || dec ? String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)) : (XML_ENTITIES[name] ?? whole),
  );
/** The text of the first `<name>` in an answer. S3's are flat enough to need no parser. */
const textOf = (xml: string, name: string): string | null => {
  const found = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return found ? decodeXml(found[1]!) : null;
};

interface Call {
  method: "GET" | "PUT" | "DELETE";
  key?: string;
  query?: Record<string, string>;
  body?: Uint8Array;
  contentType?: string;
}

export function createBucketStore(
  bucket: BucketConfig,
  deps: { fetch?: typeof fetch; now?: () => Date } = {},
): BucketStore {
  const request = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  /** Corrected by AWS's own answer when the bucket is in another region than the one set. */
  let region = bucket.region ?? DEFAULT_REGION;

  /** The store's address, and the path the bucket adds to it where it isn't in the host name. */
  const address = (): { origin: string; base: string } => {
    const url = new URL(bucket.endpoint ?? `https://s3.${region}.amazonaws.com`);
    const base = url.pathname.replace(/\/+$/, "");
    // A name with a dot isn't covered by the certificate of AWS's host names.
    if (bucket.pathStyle || (!bucket.endpoint && bucket.name.includes("."))) {
      return { origin: url.origin, base: `${base}/${encode(bucket.name)}` };
    }
    return { origin: `${url.protocol}//${bucket.name}.${url.host}`, base };
  };

  const send = async ({ method, key = "", query = {}, body, contentType }: Call): Promise<Response> => {
    const { origin, base } = address();
    const path = `${base}/${key.split("/").map(encode).join("/")}`;
    const search = Object.entries(query)
      .map(([name, value]) => `${encode(name)}=${encode(value)}`)
      .sort()
      .join("&");
    const time = now()
      .toISOString()
      .replace(/[-:]|\.\d+/g, "");
    const bodyHash = sha256(body ?? "");
    const headers: Record<string, string> = {
      ...(contentType ? { "content-type": contentType } : {}),
      host: new URL(origin).host,
      "x-amz-content-sha256": bodyHash,
      "x-amz-date": time,
    };
    const signed = Object.keys(headers).join(";");
    const scope = `${time.slice(0, 8)}/${region}/s3/aws4_request`;
    const canonical = [
      method,
      path,
      search,
      ...Object.entries(headers).map(([name, value]) => `${name}:${value}`),
      "",
      signed,
      bodyHash,
    ].join("\n");
    const signingKey = scope.split("/").reduce<string | Buffer>(hmac, `AWS4${bucket.secretAccessKey}`);
    const signature = hmac(signingKey, ["AWS4-HMAC-SHA256", time, scope, sha256(canonical)].join("\n")).toString("hex");
    const { host: _host, ...sent } = headers;
    try {
      return await request(`${origin}${path}${search ? `?${search}` : ""}`, {
        method,
        headers: {
          ...sent,
          authorization: `AWS4-HMAC-SHA256 Credential=${bucket.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
        },
        ...(body ? { body: new Uint8Array(body) } : {}),
        // A redirect would carry a signature made for another address.
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      const cause = (error as Error).cause;
      const why = cause instanceof Error && cause.message ? cause.message : (error as Error).message;
      throw new BucketError(0, null, `The bucket ${bucket.name} can't be reached: ${why}`);
    }
  };

  const call = async (what: Call): Promise<Response> => {
    let res = await send(what);
    const actual = res.headers.get("x-amz-bucket-region");
    if (!res.ok && !bucket.endpoint && actual && actual !== region) {
      region = actual;
      await res.body?.cancel();
      res = await send(what);
    }
    if (res.ok) return res;
    const xml = await res.text().catch(() => "");
    const code = textOf(xml, "Code");
    const said = [code, textOf(xml, "Message")].filter(Boolean).join(": ");
    throw new BucketError(res.status, code, `The bucket "${bucket.name}" answered ${res.status}${said && ` ${said}`}`);
  };

  return {
    async put(key, bytes, contentType) {
      const res = await call({ method: "PUT", key, body: bytes, contentType });
      await res.body?.cancel();
    },

    async get(key) {
      try {
        const res = await call({ method: "GET", key });
        return new Uint8Array(await res.arrayBuffer());
      } catch (error) {
        // Only the file: a bucket that isn't there is a setting to put right.
        if (error instanceof BucketError && error.status === 404 && error.code !== "NoSuchBucket") return null;
        throw error;
      }
    },

    async delete(key) {
      try {
        const res = await call({ method: "DELETE", key });
        await res.body?.cancel();
      } catch (error) {
        if (!(error instanceof BucketError && error.code === "NoSuchKey")) throw error;
      }
    },

    async list(prefix) {
      const objects: BucketObject[] = [];
      let token: string | null = null;
      do {
        const query: Record<string, string> = { "list-type": "2", prefix };
        if (token) query["continuation-token"] = token;
        const xml = await (await call({ method: "GET", query })).text();
        for (const [, entry] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = textOf(entry!, "Key");
          if (key) objects.push({ key, lastModified: textOf(entry!, "LastModified") ?? "" });
        }
        token = textOf(xml, "IsTruncated") === "true" ? textOf(xml, "NextContinuationToken") : null;
      } while (token);
      return objects.sort((a, b) => (a.key < b.key ? -1 : 1));
    },
  };
}
