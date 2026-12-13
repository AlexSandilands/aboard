/**
 * The cloud server on Railway: its image, a volume for the data and a bucket for the backups (docs/guide/hosting.md).
 * Railway's own format, applied with its CLI: `railway config plan`, then `railway config apply`.
 */
import { bucket, defineRailway, image, project, ref, service, volume } from "railway/iac";
import { BRAND, brandEnv } from "../packages/contracts/src/brand.ts";
import { CORTEX_IMAGE } from "../scripts/cortex-image.ts";

const PORT = "4319";

/** What only the owner knows. Filled in on Railway; a file in a repository is no place for them. */
const BY_HAND = ["WORKOS_API_KEY", "WORKOS_CLIENT_ID", "OWNER_EMAIL"].map(brandEnv);

export default defineRailway(() => {
  const data = volume("data");
  const backups = bucket("backups");
  const cortex = service("cortex", {
    source: image(`${CORTEX_IMAGE}:latest`),
    volumeMounts: { "/data": data },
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
