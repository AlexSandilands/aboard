/** Bundles what the image runs into `dist/`: the server, the entrypoint that starts it, and the thread that answers for it during an update (Dockerfile). */
import { fileURLToPath } from "node:url";
import { bundleServer } from "../../server/scripts/bundleServer.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
await bundleServer(
  { cortex: `${root}src/main.ts`, entrypoint: `${root}src/entrypoint.ts`, answer: `${root}src/answer.ts` },
  `${root}dist`,
);
console.log(`bundled ${root}dist`);
