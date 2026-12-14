import { brandEnv } from "@repo/contracts";

// The bucket a cloud server copies itself to (docs/features/cortex.md#the-image). Read in one place by the two that use
// it: the image, which tells Litestream to copy the database there, and the server, which copies the pasted images.

/** An S3-compatible bucket, the key that opens it, and the folder of this server's in it. */
export interface BucketConfig {
  name: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Where the store is, for anything but AWS. */
  endpoint: string | null;
  region: string | null;
  /** The folder the database goes to. The images go to one beside it (`imagesFolder`). */
  path: string;
  /** Whether the bucket goes in the address's path rather than its host name. */
  pathStyle: boolean;
  /** Railway's own buckets, which Litestream has to be told about. */
  railway: boolean;
}

/** The variables by what they hold, e.g. `brandEnv("BUCKET")`. */
const KEYS = {
  bucket: "BUCKET",
  accessKeyId: "BUCKET_ACCESS_KEY_ID",
  secretAccessKey: "BUCKET_SECRET_ACCESS_KEY",
  endpoint: "BUCKET_ENDPOINT",
  region: "BUCKET_REGION",
  path: "BUCKET_PATH",
  pathStyle: "BUCKET_PATH_STYLE",
} as const;

const DEFAULT_PATH = "cortex";

/** Railway's buckets, which Litestream doesn't know by this address: Tigris, with the bucket in the host name. */
const isRailwayBucket = (endpoint: string | undefined): boolean => {
  const { hostname } = endpoint && URL.canParse(endpoint) ? new URL(endpoint) : {};
  return hostname?.endsWith(".storageapi.dev") ?? false;
};

/** The store's whole address. Litestream takes one without `https://`, so the images' copy has to as well. */
function endpointOf(given: string | undefined): string | undefined {
  if (given === undefined) return undefined;
  const endpoint = given.includes("://") ? given : `https://${given}`;
  if (!URL.canParse(endpoint) || !/^https?:/i.test(endpoint)) {
    throw new Error(
      `${brandEnv(KEYS.endpoint)} must be the store's address, like https://s3.example.com, not "${given}"`,
    );
  }
  return endpoint;
}

/**
 * The bucket the environment names, or null when it names none. Half a bucket throws, naming what is missing: a server
 * that looks backed up and isn't is worse than one that doesn't start.
 */
export function loadBucket(env: Record<string, string | undefined>): BucketConfig | null {
  // Blank counts as unset, as Compose and Railway leave a variable nobody filled in.
  const value = (key: keyof typeof KEYS) => env[brandEnv(KEYS[key])]?.trim() || undefined;
  if (!(Object.keys(KEYS) as Array<keyof typeof KEYS>).some(value)) return null;
  const [name, accessKeyId, secretAccessKey] = [value("bucket"), value("accessKeyId"), value("secretAccessKey")];
  if (!name || !accessKeyId || !secretAccessKey) {
    const missing = (["bucket", "accessKeyId", "secretAccessKey"] as const).filter((key) => !value(key));
    throw new Error(
      `The backup bucket needs ${missing.map((key) => brandEnv(KEYS[key])).join(", ")} too. ` +
        `Unset every ${brandEnv(KEYS.bucket)} variable to run without a bucket`,
    );
  }
  const pathStyle = value("pathStyle");
  if (pathStyle !== undefined && pathStyle !== "true" && pathStyle !== "false") {
    throw new Error(`${brandEnv(KEYS.pathStyle)} must be true or false, not "${pathStyle}"`);
  }
  const endpoint = endpointOf(value("endpoint"));
  const railway = isRailwayBucket(endpoint);
  return {
    name,
    accessKeyId,
    secretAccessKey,
    endpoint: endpoint ?? null,
    region: value("region") ?? null,
    path: value("path") ?? DEFAULT_PATH,
    pathStyle: pathStyle === undefined ? endpoint !== undefined && !railway : pathStyle === "true",
    railway,
  };
}

/** The folder in the bucket the images go to: beside Litestream's, so neither touches the other's files. */
export const imagesFolder = ({ path }: Pick<BucketConfig, "path">): string =>
  `${path.replace(/^\/+|\/+$/g, "")}-images`;
