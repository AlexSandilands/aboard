import { brandEnv } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { boardInBucket, loadBucket, serverBucketPath } from "./bucketConfig.ts";

type Env = Record<string, string | undefined>;
const branded = (values: Env): Env =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [brandEnv(key), value]));
const keys = { BUCKET: "boards", BUCKET_ACCESS_KEY_ID: "key", BUCKET_SECRET_ACCESS_KEY: "secret" };

describe("loadBucket", () => {
  it("takes an endpoint without its https, and refuses one that is no address", () => {
    const load = (endpoint: string) => loadBucket(branded({ ...keys, BUCKET_ENDPOINT: endpoint }));
    expect(load("account.r2.cloudflarestorage.com")!.endpoint).toBe("https://account.r2.cloudflarestorage.com");
    expect(load("http://minio:9000")!.endpoint).toBe("http://minio:9000");
    expect(() => load("ftp://minio")).toThrow(brandEnv("BUCKET_ENDPOINT"));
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
