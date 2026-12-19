import { brandEnv } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { boardInBucket, loadBucket, serverBucketPath } from "./bucketConfig.ts";

type Env = Record<string, string | undefined>;
const branded = (values: Env): Env =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [brandEnv(key), value]));
const keys = { BUCKET: "boards", BUCKET_ACCESS_KEY_ID: "key", BUCKET_SECRET_ACCESS_KEY: "secret" };

describe("loadBucket", () => {
  it("is null without a bucket", () => {
    expect(loadBucket({})).toBeNull();
    // As Railway fills in a reference to a bucket that isn't there.
    expect(loadBucket(branded({ BUCKET: "", BUCKET_ENDPOINT: " " }))).toBeNull();
  });

  it("refuses half a bucket, naming what is missing", () => {
    const load = (values: Env) => () => loadBucket(branded(values));
    expect(load({ BUCKET: "boards" })).toThrow(
      `${brandEnv("BUCKET_ACCESS_KEY_ID")}, ${brandEnv("BUCKET_SECRET_ACCESS_KEY")}`,
    );
    expect(load({ ...keys, BUCKET: undefined })).toThrow(`needs ${brandEnv("BUCKET")} too`);
    expect(load({ ...keys, BUCKET_PATH_STYLE: "yes" })).toThrow(/true or false/);
  });

  it("puts the bucket in the host name on AWS and Railway, and in the path elsewhere unless told", () => {
    const style = (values: Env) => loadBucket(branded({ ...keys, ...values }))!.pathStyle;
    expect(style({})).toBe(false);
    expect(style({ BUCKET_ENDPOINT: "https://t3.storageapi.dev" })).toBe(false);
    expect(style({ BUCKET_ENDPOINT: "http://minio:9000" })).toBe(true);
    expect(style({ BUCKET_ENDPOINT: "http://minio:9000", BUCKET_PATH_STYLE: "false" })).toBe(false);
    expect(style({ BUCKET_ENDPOINT: "https://t3.storageapi.dev", BUCKET_PATH_STYLE: "true" })).toBe(true);
  });

  it("takes an endpoint without its https, and refuses one that is no address", () => {
    const load = (endpoint: string) => loadBucket(branded({ ...keys, BUCKET_ENDPOINT: endpoint }));
    expect(load("account.r2.cloudflarestorage.com")!.endpoint).toBe("https://account.r2.cloudflarestorage.com");
    expect(load("http://minio:9000")!.endpoint).toBe("http://minio:9000");
    expect(() => load("ftp://minio")).toThrow(brandEnv("BUCKET_ENDPOINT"));
  });

  it("keeps the images in a folder beside the database's", () => {
    expect(loadBucket(branded(keys))!.images).toBe("cortex-images");
    expect(loadBucket(branded({ ...keys, BUCKET_PATH: "/boards/mine/" }))!.images).toBe("boards/mine-images");
  });

  it("gives every other board folders of its own, none of them inside another's", () => {
    const server = loadBucket(branded({ ...keys, BUCKET_PATH: "/mine/" }))!;
    expect(boardInBucket(server, { id: "k3f9x2ab", first: true }, "data.sqlite")).toEqual(server);
    expect(boardInBucket(server, { id: "k3f9x2ab", first: false }, "data.sqlite")).toEqual({
      ...server,
      path: "mine-boards/k3f9x2ab/data.sqlite",
      images: "mine-boards/k3f9x2ab/images",
    });
    expect(serverBucketPath(server)).toBe("mine-server");
  });
});
