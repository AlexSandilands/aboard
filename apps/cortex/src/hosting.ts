import { SIGN_IN_CALLBACK_PATH, brandEnv } from "@repo/contracts";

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

/** The bucket variables by what they hold, e.g. `brandEnv("BUCKET")`. */
const KEYS = {
  bucket: "BUCKET",
  accessKeyId: "BUCKET_ACCESS_KEY_ID",
  secretAccessKey: "BUCKET_SECRET_ACCESS_KEY",
  endpoint: "BUCKET_ENDPOINT",
  region: "BUCKET_REGION",
  path: "BUCKET_PATH",
  pathStyle: "BUCKET_PATH_STYLE",
} as const;

/** The folder in the bucket. */
const DEFAULT_PATH = "cortex";

/** Railway's buckets, which Litestream doesn't know by this address: Tigris, with the bucket in the host name. */
const isRailwayBucket = (endpoint: string | undefined): boolean => {
  const { hostname } = endpoint && URL.canParse(endpoint) ? new URL(endpoint) : {};
  return hostname?.endsWith(".storageapi.dev") ?? false;
};

/**
 * Litestream's config for copying `dbPath` to the bucket the environment names, or null when it names none. Half a
 * bucket throws, naming what is missing: a server that looks backed up and isn't is worse than one that doesn't start.
 */
export function litestreamConfig(env: Env, dbPath: string): string | null {
  const value = (key: keyof typeof KEYS) => read(env, brandEnv(KEYS[key]));
  if (!Object.values(KEYS).some((key) => read(env, brandEnv(key)))) return null;
  const missing = (["bucket", "accessKeyId", "secretAccessKey"] as const).filter((key) => !value(key));
  if (missing.length > 0) {
    throw new Error(
      `The backup bucket needs ${missing.map((key) => brandEnv(KEYS[key])).join(", ")} too. ` +
        `Unset every ${brandEnv(KEYS.bucket)} variable to run without backups`,
    );
  }
  const pathStyle = value("pathStyle");
  if (pathStyle !== undefined && pathStyle !== "true" && pathStyle !== "false") {
    throw new Error(`${brandEnv(KEYS.pathStyle)} must be true or false, not "${pathStyle}"`);
  }
  const endpoint = value("endpoint");
  const railway = isRailwayBucket(endpoint);
  const config = {
    dbs: [
      {
        path: dbPath,
        replica: {
          type: "s3",
          bucket: value("bucket"),
          path: value("path") ?? DEFAULT_PATH,
          endpoint,
          region: value("region"),
          "access-key-id": value("accessKeyId"),
          "secret-access-key": value("secretAccessKey"),
          // Most stores need it, and it does no harm in the rest. Litestream only does it for the ones it knows.
          "sign-payload": true,
          "force-path-style": pathStyle === undefined ? endpoint !== undefined && !railway : pathStyle === "true",
          // As Litestream does for Tigris under its own address.
          ...(railway ? { "require-content-md5": false } : {}),
        },
      },
    ],
    // How far back a restore can go.
    snapshot: { interval: "24h", retention: "168h" },
  };
  // JSON is YAML, whose strings may also spell a character by its code. Litestream expands `$NAME` in the file before it
  // reads it as YAML, so a $ in a key has to hide from that.
  return JSON.stringify(config, null, 2).replaceAll("$", "\\x24");
}
