import { SIGN_IN_CALLBACK_PATH, brandEnv } from "@repo/contracts";
import type { BucketConfig } from "@repo/server/bucket";

// What the image makes of the environment its host gives it (docs/features/cortex.md#the-image). Pure, so it can be
// tested without a container; entrypoint.ts acts on it.

export type Env = Record<string, string | undefined>;

/** Where the image keeps its data: the path to mount a volume at. */
const DATA_DIR = "/data";

/** A variable's value, or undefined when it is unset or blank, as Compose and Railway leave one nobody filled in. */
const read = (env: Env, name: string): string | undefined => env[name]?.trim() || undefined;

/**
 * The server's environment in the image: its data on the volume, listening beyond the container, and on Railway what
 * Railway already says (its proxy, the port it calls and the public address). Anything set by hand wins.
 */
export function serverEnv(env: Env): Env {
  const domain = read(env, "RAILWAY_PUBLIC_DOMAIN");
  const defaults: Record<string, string | undefined> = {
    HOME: read(env, "RAILWAY_VOLUME_MOUNT_PATH") ?? DATA_DIR,
    BIND: "public",
    PORT: read(env, "PORT"),
    PROXY: read(env, "RAILWAY_PROJECT_ID") && "railway",
    WORKOS_REDIRECT_URL: domain && `https://${domain}${SIGN_IN_CALLBACK_PATH}`,
  };
  const set = Object.entries(defaults).map(([key, value]) => {
    const name = brandEnv(key);
    return [name, read(env, name) ?? value];
  });
  return { ...env, ...Object.fromEntries(set) };
}

/** Litestream's config for copying `dbPath` to `bucket`. */
export function litestreamConfig(bucket: BucketConfig, dbPath: string): string {
  const config = {
    dbs: [
      {
        path: dbPath,
        replica: {
          type: "s3",
          bucket: bucket.name,
          path: bucket.path,
          endpoint: bucket.endpoint ?? undefined,
          region: bucket.region ?? undefined,
          "access-key-id": bucket.accessKeyId,
          "secret-access-key": bucket.secretAccessKey,
          // Most stores need it, and it does no harm in the rest. Litestream only does it for the ones it knows.
          "sign-payload": true,
          "force-path-style": bucket.pathStyle,
          // As Litestream does for Tigris under its own address.
          ...(bucket.railway ? { "require-content-md5": false } : {}),
        },
      },
    ],
    // How far back a restore can go. Deleted images are kept in the bucket as long (DELETED_IMAGE_MS in
    // apps/server/src/services/imageCopies.ts).
    snapshot: { interval: "24h", retention: "168h" },
  };
  // JSON is YAML, whose strings may also spell a character by its code. Litestream expands `$NAME` in the file before it
  // reads it as YAML, so a $ in a key has to hide from that.
  return JSON.stringify(config, null, 2).replaceAll("$", "\\x24");
}
