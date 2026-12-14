import { brandEnv } from "@repo/contracts";
import { loadBucket } from "@repo/server/bucket";
import { describe, expect, it } from "vitest";
import { litestreamConfig, serverEnv, type Env } from "./hosting.ts";

const branded = (values: Env): Env =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [brandEnv(key), value]));

describe("serverEnv", () => {
  it("keeps the data on the volume and listens beyond the container", () => {
    expect(serverEnv({})).toMatchObject(branded({ HOME: "/data", BIND: "public" }));
    expect(serverEnv({})[brandEnv("PROXY")]).toBeUndefined();
  });

  it("takes from Railway what Railway says", () => {
    const railway = {
      RAILWAY_PROJECT_ID: "p",
      RAILWAY_PUBLIC_DOMAIN: "board.up.railway.app",
      RAILWAY_VOLUME_MOUNT_PATH: "/app/data",
      PORT: "8080",
    };
    expect(serverEnv(railway)).toMatchObject(
      branded({
        HOME: "/app/data",
        PORT: "8080",
        PROXY: "railway",
        WORKOS_REDIRECT_URL: "https://board.up.railway.app/auth/callback",
      }),
    );
  });

  it("lets what is set by hand win, and takes a blank for unset", () => {
    const railway = { RAILWAY_PROJECT_ID: "p", RAILWAY_PUBLIC_DOMAIN: "board.up.railway.app", PORT: "8080" };
    const own = branded({
      PORT: "9000",
      BIND: "loopback",
      WORKOS_REDIRECT_URL: "https://board.example.com/auth/callback",
    });
    expect(serverEnv({ ...railway, ...own })).toMatchObject(own);
    // A blank port would be read as 0: any free one.
    expect(serverEnv(branded({ PORT: "", PROXY: " " }))).toMatchObject(branded({ PORT: undefined, PROXY: undefined }));
  });
});

describe("litestreamConfig", () => {
  const keys = { BUCKET: "boards", BUCKET_ACCESS_KEY_ID: "key", BUCKET_SECRET_ACCESS_KEY: "secret" };
  const config = (values: Env) => litestreamConfig(loadBucket(branded({ ...keys, ...values }))!, "/data/data.sqlite");
  const replica = (values: Env) =>
    (JSON.parse(config(values)) as { dbs: Array<{ replica: Record<string, unknown> }> }).dbs[0]!.replica;

  it("copies to the folder the images go beside, and leaves out what isn't set", () => {
    expect(replica({})).toMatchObject({ bucket: "boards", path: "cortex", "access-key-id": "key" });
    expect(replica({})).not.toHaveProperty("endpoint");
    expect(replica({ BUCKET_PATH: "mine" })).toMatchObject({ path: "mine" });
  });

  it("is told about Railway's buckets", () => {
    const railway = replica({ BUCKET_ENDPOINT: "https://t3.storageapi.dev" });
    expect(railway).toMatchObject({ "force-path-style": false, "require-content-md5": false });
    expect(replica({ BUCKET_ENDPOINT: "http://minio:9000" })).not.toHaveProperty("require-content-md5");
  });

  it("hides a $ from Litestream, which would read a variable's name after it", () => {
    const text = config({ BUCKET_SECRET_ACCESS_KEY: "se$cret" });
    expect(text).not.toContain("$");
    expect(text).toContain(String.raw`se\x24cret`);
  });
});
