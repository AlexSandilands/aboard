/**
 * The cloud server on Railway: its image, a volume for the data and a bucket for the backups (docs/guide/hosting.md).
 * Railway's own format, applied with its CLI: `railway config plan`, then `railway config apply`.
 */
import { bucket, defineRailway, image, project, ref, service, volume } from "railway/iac";
import { BRAND, brandEnv } from "../packages/contracts/src/brand.ts";
import { CORTEX_IMAGE } from "../scripts/cortex-image.ts";

const PORT = "4319";

/** The image's version. `latest` is there from the first full release with Cortex on; before it, name one: `1.5.0-rc.1`. */
const VERSION = "latest";

/**
 * The disk's region and size, once Railway has made it, such as `{ region: "asia-southeast1-eqsg3a", sizeMB: 50_000 }`.
 * Railway fills them in itself, and a plan of this file without them would clear them, which it calls destructive: write
 * what it shows it would clear before you apply the file again.
 */
const DISK: { region?: string; sizeMB?: number } = {};

/**
 * What is filled in on Railway: what only the owner knows, then what they may set. Applying this file again would delete
 * a variable it neither has nor ignores.
 */
const BY_HAND = [
  "SIGN_IN",
  "PUBLIC_URL",
  "WORKOS_API_KEY",
  "WORKOS_CLIENT_ID",
  "OWNER_EMAIL",
  "WORKOS_REDIRECT_URL",
  "OIDC_ISSUER",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "BUCKET_PATH",
  "BUCKET_PATH_STYLE",
].map(brandEnv);

export default defineRailway(() => {
  const data = volume("data", DISK);
  const backups = bucket("backups");
  const cortex = service("cortex", {
    source: image(`${CORTEX_IMAGE}:${VERSION}`),
    // The bucket has the database to the half minute; this has the pasted images too, and can be put back on Railway.
    volumeMounts: { "/data": { ...data, backupSchedules: ["DAILY"] } },
    healthcheck: "/api/health",
    // A restore from the bucket comes before the first answer.
    healthcheckTimeout: 300,
    // Railway gives none unless asked: the time to send the last changes to the bucket.
    deploy: { restartPolicyType: "ALWAYS", drainingSeconds: 30 },
    // The image takes the public address and Railway's proxy from Railway's own variables (apps/cortex/src/hosting.ts).
    env: {
      PORT,
      [brandEnv("COOKIE_SECRET")]: { generator: "${{secret(48)}}", isSealed: true },
      [brandEnv("BUCKET")]: ref(backups, "BUCKET"),
      [brandEnv("BUCKET_ENDPOINT")]: ref(backups, "ENDPOINT"),
      [brandEnv("BUCKET_REGION")]: ref(backups, "REGION"),
      [brandEnv("BUCKET_ACCESS_KEY_ID")]: ref(backups, "ACCESS_KEY_ID"),
      [brandEnv("BUCKET_SECRET_ACCESS_KEY")]: ref(backups, "SECRET_ACCESS_KEY"),
    },
  });
  return project(`${BRAND.id}-cortex`, {
    resources: [data, backups, cortex],
    variables: { ignore: ["RAILWAY_*", ...BY_HAND] },
  });
});
