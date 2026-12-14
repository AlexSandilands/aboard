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
  /** The folder the database goes to. */
  path: string;
  /** The folder the images go to: beside the database's, so neither touches the other's files. */
  images: string;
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

/**
 * How long the bucket keeps what was changed or deleted: how far back Litestream can take a database there, and so how
 * long the images a board had then, and the copies of a deleted board, have to stay.
 */
export const BUCKET_KEEPS_MS = 7 * 24 * 60 * 60 * 1000;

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
    images: firstBoardsImages(value("path") ?? DEFAULT_PATH),
    pathStyle: pathStyle === undefined ? endpoint !== undefined && !railway : pathStyle === "true",
    railway,
  };
}

const trimmed = (path: string): string => path.replace(/^\/+|\/+$/g, "");

// A server's folders in the bucket are side by side, so none is in another: `cortex` and `cortex-images` are the first
// board's, as they were before a server could hold several.

const firstBoardsImages = (path: string): string => `${trimmed(path)}-images`;

/** Where the list of boards goes, with the devices and what else is the server's. */
export const serverBucketPath = ({ path }: Pick<BucketConfig, "path">): string => `${trimmed(path)}-server`;

/** The folder with every board but the first, each in one named after its id. */
export const boardsBucketPath = ({ path }: Pick<BucketConfig, "path">): string => `${trimmed(path)}-boards`;

/** Where a board goes in the server's bucket. `file` is its database's name, which Litestream makes a folder of. */
export function boardInBucket<B extends Pick<BucketConfig, "path" | "images">>(
  server: B,
  { id, first }: { id: string; first: boolean },
  file: string,
): B {
  if (first) return server;
  const folder = `${boardsBucketPath(server)}/${id}`;
  return { ...server, path: `${folder}/${file}`, images: `${folder}/images` };
}
