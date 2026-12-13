import { brandEnv } from "@repo/contracts";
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
  const replica = (values: Env) =>
    (JSON.parse(litestreamConfig(branded(values), "/data/data.sqlite")!) as { dbs: Array<{ replica: object }> }).dbs[0]!
      .replica;

  it("is null without a bucket", () => {
    expect(litestreamConfig({}, "/data/data.sqlite")).toBeNull();
    // As Railway fills in a reference to a bucket that isn't there.
    expect(litestreamConfig(branded({ BUCKET: "", BUCKET_ENDPOINT: "" }), "/data/data.sqlite")).toBeNull();
  });

  it("refuses half a bucket, naming what is missing", () => {
    const config = (values: Env) => () => litestreamConfig(branded(values), "/data/data.sqlite");
    expect(config({ BUCKET: "boards" })).toThrow(
      `${brandEnv("BUCKET_ACCESS_KEY_ID")}, ${brandEnv("BUCKET_SECRET_ACCESS_KEY")}`,
    );
    expect(config({ ...keys, BUCKET: undefined })).toThrow(`needs ${brandEnv("BUCKET")} too`);
    expect(config({ ...keys, BUCKET_PATH_STYLE: "yes" })).toThrow(/true or false/);
  });

  it("puts the bucket in the host name on AWS and Railway, and in the path elsewhere unless told", () => {
    const style = (values: Env) => (replica({ ...keys, ...values }) as Record<string, unknown>)["force-path-style"];
    expect(style({})).toBe(false);
    expect(style({ BUCKET_ENDPOINT: "https://t3.storageapi.dev" })).toBe(false);
    expect(style({ BUCKET_ENDPOINT: "http://minio:9000" })).toBe(true);
    expect(style({ BUCKET_ENDPOINT: "http://minio:9000", BUCKET_PATH_STYLE: "false" })).toBe(false);
    expect(style({ BUCKET_ENDPOINT: "https://t3.storageapi.dev", BUCKET_PATH_STYLE: "true" })).toBe(true);
  });

  it("hides a $ from Litestream, which would read a variable's name after it", () => {
    const config = litestreamConfig(branded({ ...keys, BUCKET_SECRET_ACCESS_KEY: "se$cret" }), "/data/data.sqlite");
    expect(config).not.toContain("$");
    expect(config).toContain(String.raw`se\x24cret`);
  });
});
