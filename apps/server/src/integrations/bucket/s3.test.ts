import { describe, expect, it } from "vitest";
import type { BucketConfig } from "../../bucketConfig.ts";
import { createFakeBucket, TEST_BUCKET } from "../../test/fakeBucket.ts";
import { createBucketStore } from "./s3.ts";

const AWS: BucketConfig = { ...TEST_BUCKET, endpoint: null, region: null, pathStyle: false };

/** The calls a store makes, answered one after another. */
function recording(bucket: BucketConfig, answers: Response[]) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const store = createBucketStore(bucket, {
    now: () => new Date("2026-12-14T10:00:00.123Z"),
    fetch: (url, init) => {
      calls.push({ url: url as string, headers: init!.headers as Record<string, string> });
      return Promise.resolve(answers.shift() ?? new Response(null, { status: 200 }));
    },
  });
  return { store, calls };
}

describe("the bucket client", () => {
  it("puts, gets, lists over several pages and deletes", async () => {
    const fake = createFakeBucket();
    const store = createBucketStore(TEST_BUCKET, { fetch: fake.fetch });
    const names = ["images/a b.png", "images/b&c.png", "images/ü(1).png", "images/z.png", "other/x.png"];
    for (const name of names) await store.put(name, new TextEncoder().encode(name), "image/png");
    expect((await store.list("images/")).map((f) => f.key).sort()).toEqual(names.slice(0, 4).sort());
    expect(new TextDecoder().decode(await store.get("images/ü(1).png"))).toBe("images/ü(1).png");
    await store.delete("images/z.png");
    await store.delete("images/z.png");
    expect(await store.get("images/z.png")).toBeNull();
  });

  it("addresses a bucket by host name or by path", async () => {
    const aws = recording(AWS, []);
    await aws.store.put("a/b.png", new Uint8Array(1), "image/png");
    expect(aws.calls[0]!.url).toBe("https://boards.s3.us-east-1.amazonaws.com/a/b.png");
    const dotted = recording({ ...AWS, name: "my.boards" }, []);
    await dotted.store.put("b.png", new Uint8Array(1), "image/png");
    expect(dotted.calls[0]!.url).toBe("https://s3.us-east-1.amazonaws.com/my.boards/b.png");
    const path = recording(TEST_BUCKET, []);
    await path.store.put("b.png", new Uint8Array(1), "image/png");
    expect(path.calls[0]!.url).toBe("https://bucket.test/boards/b.png");
  });

  it("signs the request, and never sends the secret", async () => {
    const { store, calls } = recording(TEST_BUCKET, []);
    await store.put("b.png", new Uint8Array(1), "image/png");
    expect(calls[0]!.headers).toMatchObject({ "x-amz-date": "20261214T100000Z" });
    // What this client signed when rclone's S3 server accepted it, so a change to the signing shows.
    expect(calls[0]!.headers["authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=key/20261214/auto/s3/aws4_request, " +
        "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, " +
        "Signature=c6473c31344d269a8fb959d546536a4f9069930097e78e3d36c513b2708b2132",
    );
    expect(JSON.stringify(calls)).not.toContain("secret");
  });

  it("asks again in the region AWS says the bucket is in", async () => {
    const wrong = new Response("", { status: 301, headers: { "x-amz-bucket-region": "eu-west-1" } });
    const { store, calls } = recording(AWS, [wrong]);
    await store.put("b.png", new Uint8Array(1), "image/png");
    expect(calls.map((call) => new URL(call.url).host)).toEqual([
      "boards.s3.us-east-1.amazonaws.com",
      "boards.s3.eu-west-1.amazonaws.com",
    ]);
    expect(calls[1]!.headers["authorization"]).toContain("/eu-west-1/s3/");
  });

  it("says what the store refused, and what kept it from being reached", async () => {
    const fake = createFakeBucket();
    const store = createBucketStore(TEST_BUCKET, { fetch: fake.fetch });
    fake.state.refuse = "SignatureDoesNotMatch";
    await expect(store.list("")).rejects.toThrow('The bucket "boards" answered 403 SignatureDoesNotMatch: No entry');
    fake.state.refuse = null;
    fake.state.down = true;
    await expect(store.get("a")).rejects.toThrow("The bucket boards can't be reached: connect ECONNREFUSED");
  });

  it("tells a bucket that isn't there from a file that isn't", async () => {
    const none = new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
    await expect(recording(TEST_BUCKET, [none]).store.get("a")).rejects.toThrow("NoSuchBucket");
  });
});
