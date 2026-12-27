import { copyFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import config from "./vite.config.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const require = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const { build } = await import(pathToFileURL(require.resolve("vite")).href);
await build({ ...(await config()), logLevel: "warn" });
copyFileSync(here + "dist/index.html", here + "../462-setup-guide.html");
rmSync(here + "dist", { recursive: true });
