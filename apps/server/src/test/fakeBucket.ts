import type { BucketConfig } from "../bucketConfig.ts";

export const TEST_BUCKET: BucketConfig = {
  name: "boards",
  accessKeyId: "key",
  secretAccessKey: "secret",
  endpoint: "https://bucket.test",
  region: "auto",
  path: "cortex",
  images: "cortex-images",
  pathStyle: true,
  railway: false,
};

/** An S3 store in memory, as `fetch` reaches it: what the bucket client calls, two files to a page of a listing. */
export function createFakeBucket(name = TEST_BUCKET.name) {
  const files = new Map<string, { bytes: Uint8Array; at: string }>();
  const requests: Array<{ method: string; key: string }> = [];
  const state = {
    /** What every request is refused with, such as `SignatureDoesNotMatch`. */
    refuse: null as string | null,
    /** The network is down. */
    down: false,
    now: () => new Date(),
  };
  const xml = (body: string, status = 200) => new Response(`<?xml version="1.0"?>${body}`, { status });

  const fetchIt: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const key = decodeURIComponent(url.pathname).slice(`/${name}/`.length);
    requests.push({ method, key });
    if (state.down) throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    if (state.refuse) {
      return xml(`<Error><Code>${state.refuse}</Code><Message>No entry</Message></Error>`, 403);
    }
    if (method === "PUT") {
      const bytes = new Uint8Array(await new Response(init!.body).arrayBuffer());
      files.set(key, { bytes, at: state.now().toISOString() });
      return new Response(null, { status: 200 });
    }
    if (method === "DELETE") {
      files.delete(key);
      return new Response(null, { status: 204 });
    }
    if (key === "") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const after = url.searchParams.get("continuation-token") ?? "";
      const left = [...files.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
      const page = left.slice(0, 2);
      const more = left.length > page.length;
      return xml(
        `<ListBucketResult><IsTruncated>${more}</IsTruncated>${
          more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ""
        }${page
          .map((k) => `<Contents><Key>${k}</Key><LastModified>${files.get(k)!.at}</LastModified></Contents>`)
          .join("")}</ListBucketResult>`,
      );
    }
    const file = files.get(key);
    if (!file) return xml("<Error><Code>NoSuchKey</Code><Message>Not there</Message></Error>", 404);
    return new Response(new Uint8Array(file.bytes), { status: 200 });
  };
  return { files, requests, state, fetch: fetchIt };
}
