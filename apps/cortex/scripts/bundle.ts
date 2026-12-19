/** Bundles what the image runs into `dist/`: the server, and the entrypoint that starts it (Dockerfile). */
import { fileURLToPath } from "node:url";
import { bundleServer } from "../../server/scripts/bundleServer.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
await bundleServer({ cortex: `${root}src/main.ts`, entrypoint: `${root}src/entrypoint.ts` }, `${root}dist`);
console.log(`bundled ${root}dist`);
